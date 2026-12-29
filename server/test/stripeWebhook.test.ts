import { createHmac, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { stripeApiVersion } from "../services/stripe.js";
import { handleApiRequest } from "./apiHandler.js";

// The test runtime wires Stripe to the E2E fake (NODE_ENV=test). These tests stage Stripe's answers
// on globalThis.fetch instead, so the fake's client is the ordinary fetch client.
vi.mock("../services/stripeFake.js", async () => {
  const FetchHttpClient = await import("effect/http/FetchHttpClient");
  return { stripeFakeHttp: FetchHttpClient.layer };
});

const runId = Math.random().toString(36).slice(2, 8);
const webhookUrl = "http://localhost/api/stripe/webhook";
const secret = requiredEnv("STRIPE_WEBHOOK_SECRET");
const nowSeconds = () => Math.floor(Date.now() / 1000);

let ownerPool: pg.Pool;
let payerId = "";

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function forceIpv4(urlString: string): string {
  const url = new URL(urlString);
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url.toString();
}

/** Stripe's v1 signature: HMAC-SHA256 over the bytes of `<t>.` followed by the body bytes. */
function signatureOver(timestamp: number, body: Uint8Array<ArrayBuffer>): string {
  return createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest("hex");
}

/** A delivery as Stripe signs it, with the body sent as the given text or bytes. */
function signedRequest(
  body: string | Uint8Array<ArrayBuffer>,
  timestamp = nowSeconds(),
  signature?: string,
): Request {
  const bytes: Uint8Array<ArrayBuffer> =
    typeof body === "string" ? new TextEncoder().encode(body) : body;
  return new Request(webhookUrl, {
    method: "POST",
    headers: {
      "stripe-signature": `t=${timestamp},v1=${signature ?? signatureOver(timestamp, bytes)}`,
    },
    body: new Blob([bytes]),
  });
}

const byteOrderMark = new Uint8Array([0xef, 0xbb, 0xbf]);

function withByteOrderMark(bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  return new Uint8Array([...byteOrderMark, ...bytes]);
}

// Stripe's copy of each subscription, which GET /v1/subscriptions/{id} answers. A test stages the
// state Stripe holds at the moment the webhook reads it; events carry their own, possibly older, copy.
type StripeAnswer =
  | { readonly status: 200; readonly object: unknown }
  | { readonly status: 404 | 500 };
const stripeAnswers = new Map<string, StripeAnswer>();
// Each retrieve the webhook made: the subscription id and the Stripe-Version it sent.
const stripeCalls: { subscription: string; stripeVersion: string | null }[] = [];
// Each cancellation the webhook asked for: the subscription id and the form fields it sent.
const cancelCalls: { subscription: string; form: Record<string, string> }[] = [];
// Subscriptions whose cancellation Stripe refuses, as it does for one it no longer has.
const refusedCancellations = new Set<string>();

interface SubscriptionOptions {
  subscriptionId: string;
  customerId: string;
  status?: string;
  periodEndInDays?: number;
  cancelAtPeriodEnd?: boolean;
  payer?: string | null;
  createdSecondsAgo?: number;
  type?: string;
  eventId?: string;
}

function subscriptionObject(options: SubscriptionOptions): Record<string, unknown> {
  const metadata = options.payer === null ? {} : { payer_id: options.payer ?? payerId };
  return {
    id: options.subscriptionId,
    object: "subscription",
    customer: options.customerId,
    status: options.status ?? "active",
    cancel_at_period_end: options.cancelAtPeriodEnd ?? false,
    metadata,
    items: {
      data: [
        {
          price: { id: "price_test_monthly", metadata: { plan: "monthly" } },
          current_period_end: nowSeconds() + (options.periodEndInDays ?? 30) * 86400,
        },
      ],
    },
  };
}

/** The webhook body for one subscription event. It stages nothing: see `deliver`. */
function subscriptionEvent(options: SubscriptionOptions & { type: string }): string {
  return JSON.stringify({
    id: options.eventId ?? `evt_${randomUUID()}`,
    type: options.type,
    created: nowSeconds() - (options.createdSecondsAgo ?? 0),
    data: { object: subscriptionObject(options) },
  });
}

/** Stripe holds this state for the subscription when the webhook reads it. */
function stripeHolds(options: SubscriptionOptions): void {
  stripeAnswers.set(options.subscriptionId, { status: 200, object: subscriptionObject(options) });
}

/** Stripe holds the state this event describes, then the event is delivered. */
function deliver(options: SubscriptionOptions & { type: string }): Promise<Response> {
  stripeHolds(options);
  return handleApiRequest(signedRequest(subscriptionEvent(options)));
}

async function subscriptionRow(subscriptionId: string) {
  const result = await ownerPool.query(
    `select payer_id, stripe_customer_id, status, price_id, plan, cancel_at_period_end, current_period_end
       from app_public.subscriptions where stripe_subscription_id = $1`,
    [subscriptionId],
  );
  return result.rows[0];
}

async function recordedEvent(eventId: string) {
  const result = await ownerPool.query(`select type from app_private.stripe_events where id = $1`, [
    eventId,
  ]);
  return result.rows[0];
}

const realFetch = globalThis.fetch;

beforeAll(async () => {
  // The webhook's one outbound call goes to Stripe's API. Stripe is answered from stripeAnswers;
  // any other URL reaches the network as usual.
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname !== "api.stripe.com") {
      return realFetch(input, init);
    }
    const subscription = /^\/v1\/subscriptions\/([^/]+)$/.exec(url.pathname)?.[1] ?? "";
    stripeCalls.push({
      subscription,
      stripeVersion: request.headers.get("stripe-version"),
    });
    if (request.method === "POST") {
      cancelCalls.push({
        subscription,
        form: Object.fromEntries(new URLSearchParams(await request.text())),
      });
      if (refusedCancellations.has(subscription)) {
        return Response.json({ error: { message: "refused" } }, { status: 400 });
      }
      return Response.json({ id: subscription, cancel_at_period_end: true });
    }
    const answer = stripeAnswers.get(subscription);
    if (answer === undefined) {
      return new Response("no answer staged for this subscription", { status: 500 });
    }
    if (answer.status === 200) {
      return Response.json(answer.object);
    }
    return Response.json({ error: { type: "invalid_request_error" } }, { status: answer.status });
  });

  ownerPool = new pg.Pool({ connectionString: forceIpv4(requiredEnv("DATABASE_URL")) });
  const username = `webhook_payer_${runId}`;
  const created = await ownerPool.query(
    `select id from app_private.really_create_user($1::citext, $1, null, true, $2::citext, $3)`,
    [username, `${username}@test.com`, `${username}123`],
  );
  payerId = created.rows[0].id;
  await ownerPool.query(`update app_public.users set role = 'parent' where id = $1`, [payerId]);
}, 120_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await ownerPool?.end();
});

describe("Stripe webhook", () => {
  it("applies a subscription.created event whose body is not canonical JSON, so the signature covers the exact bytes", async () => {
    const options = {
      type: "customer.subscription.created",
      subscriptionId: `sub_${randomUUID()}`,
      customerId: `cus_${randomUUID()}`,
      periodEndInDays: 45,
    };
    stripeHolds(options);
    const canonical = subscriptionEvent(options);
    // Extra spaces and line breaks: a re-serialized body would not match the signature.
    const body = canonical.replaceAll(",", ",\n    ").replaceAll(":", " : ");

    const response = await handleApiRequest(signedRequest(body));

    expect(response.status).toBe(200);
    expect(await subscriptionRow(options.subscriptionId)).toMatchObject({
      payer_id: payerId,
      stripe_customer_id: options.customerId,
      status: "active",
      price_id: "price_test_monthly",
      plan: "monthly",
      cancel_at_period_end: false,
    });
  });

  it("applies an event whose signed bytes begin with a byte-order mark, so the handler reads the body unchanged", async () => {
    const options = {
      type: "customer.subscription.created",
      subscriptionId: `sub_${randomUUID()}`,
      customerId: `cus_${randomUUID()}`,
    };
    stripeHolds(options);
    const json = new TextEncoder().encode(subscriptionEvent(options));

    const response = await handleApiRequest(signedRequest(withByteOrderMark(json)));

    expect(response.status).toBe(200);
    expect(await subscriptionRow(options.subscriptionId)).toMatchObject({
      stripe_customer_id: options.customerId,
    });
  });

  it("refuses a body whose bytes differ from the bytes that were signed", async () => {
    const eventId = `evt_${randomUUID()}`;
    const options = {
      type: "customer.subscription.created",
      eventId,
      subscriptionId: `sub_${randomUUID()}`,
      customerId: `cus_${randomUUID()}`,
    };
    const json = new TextEncoder().encode(subscriptionEvent(options));
    const timestamp = nowSeconds();
    const signature = signatureOver(timestamp, json);

    const response = await handleApiRequest(
      signedRequest(withByteOrderMark(json), timestamp, signature),
    );

    expect(response.status).toBe(400);
    expect(await subscriptionRow(options.subscriptionId)).toBeUndefined();
    expect(await recordedEvent(eventId)).toBeUndefined();
  });

  it("refuses a signature that does not match, and writes nothing", async () => {
    const eventId = `evt_${randomUUID()}`;
    const subscriptionId = `sub_${randomUUID()}`;
    const body = subscriptionEvent({
      type: "customer.subscription.created",
      eventId,
      subscriptionId,
      customerId: `cus_${randomUUID()}`,
    });

    const response = await handleApiRequest(signedRequest(body, nowSeconds(), "00".repeat(32)));

    expect(response.status).toBe(400);
    expect(await subscriptionRow(subscriptionId)).toBeUndefined();
    expect(await recordedEvent(eventId)).toBeUndefined();
  });

  it("refuses a signature that is not hex, without a database write", async () => {
    const eventId = `evt_${randomUUID()}`;
    const body = subscriptionEvent({
      type: "customer.subscription.created",
      eventId,
      subscriptionId: `sub_${randomUUID()}`,
      customerId: `cus_${randomUUID()}`,
    });

    const response = await handleApiRequest(signedRequest(body, nowSeconds(), "not-hex!"));

    expect(response.status).toBe(400);
    expect(await recordedEvent(eventId)).toBeUndefined();
  });

  it("refuses a timestamp more than five minutes old, even with a valid signature", async () => {
    const subscriptionId = `sub_${randomUUID()}`;
    const body = subscriptionEvent({
      type: "customer.subscription.created",
      subscriptionId,
      customerId: `cus_${randomUUID()}`,
    });

    const response = await handleApiRequest(signedRequest(body, nowSeconds() - 6 * 60));

    expect(response.status).toBe(400);
    expect(await subscriptionRow(subscriptionId)).toBeUndefined();
  });

  it("answers 200 for a replayed event id, changes nothing, and makes no Stripe call", async () => {
    const eventId = `evt_${randomUUID()}`;
    const options = {
      type: "customer.subscription.created",
      eventId,
      subscriptionId: `sub_${randomUUID()}`,
      customerId: `cus_${randomUUID()}`,
      status: "active",
    };
    expect((await deliver(options)).status).toBe(200);
    const callsBeforeReplay = stripeCalls.length;

    const replay = await handleApiRequest(
      signedRequest(subscriptionEvent({ ...options, status: "canceled" })),
    );

    expect(replay.status).toBe(200);
    expect(stripeCalls.length).toBe(callsBeforeReplay);
    expect(await subscriptionRow(options.subscriptionId)).toMatchObject({ status: "active" });
  });

  it("applies customer.subscription.updated to the existing row", async () => {
    const subscriptionId = `sub_${randomUUID()}`;
    const customerId = `cus_${randomUUID()}`;
    await deliver({
      type: "customer.subscription.created",
      subscriptionId,
      customerId,
      createdSecondsAgo: 10,
    });

    const response = await deliver({
      type: "customer.subscription.updated",
      subscriptionId,
      customerId,
      status: "past_due",
      cancelAtPeriodEnd: true,
    });

    expect(response.status).toBe(200);
    expect(await subscriptionRow(subscriptionId)).toMatchObject({
      status: "past_due",
      cancel_at_period_end: true,
    });
  });

  it("applies customer.subscription.deleted as a canceled subscription", async () => {
    const subscriptionId = `sub_${randomUUID()}`;

    const response = await deliver({
      type: "customer.subscription.deleted",
      subscriptionId,
      customerId: `cus_${randomUUID()}`,
      status: "canceled",
    });

    expect(response.status).toBe(200);
    expect(await subscriptionRow(subscriptionId)).toMatchObject({ status: "canceled" });
  });

  it("answers 200 and records checkout.session.completed without writing a subscription", async () => {
    const eventId = `evt_${randomUUID()}`;
    const subscriptionId = `sub_${randomUUID()}`;
    const body = JSON.stringify({
      id: eventId,
      type: "checkout.session.completed",
      data: {
        object: {
          id: `cs_${randomUUID()}`,
          object: "checkout.session",
          customer: `cus_${randomUUID()}`,
          subscription: subscriptionId,
          client_reference_id: payerId,
        },
      },
    });

    const response = await handleApiRequest(signedRequest(body));

    expect(response.status).toBe(200);
    expect(await recordedEvent(eventId)).toEqual({ type: "checkout.session.completed" });
    expect(await subscriptionRow(subscriptionId)).toBeUndefined();
  });

  it("answers 200 and records an unknown event type", async () => {
    const eventId = `evt_${randomUUID()}`;
    const body = JSON.stringify({ id: eventId, type: "invoice.paid", data: { object: {} } });

    const response = await handleApiRequest(signedRequest(body));

    expect(response.status).toBe(200);
    expect(await recordedEvent(eventId)).toEqual({ type: "invoice.paid" });
  });

  it("keeps the newer row when an older updated event arrives after it", async () => {
    const subscriptionId = `sub_${randomUUID()}`;
    const customerId = `cus_${randomUUID()}`;
    await deliver({
      type: "customer.subscription.updated",
      subscriptionId,
      customerId,
      status: "active",
      createdSecondsAgo: 0,
    });

    // Stripe now answers a state that differs from the newer row. Only the ordering guard keeps
    // the row as it is: the older event's time is earlier than the row's.
    const response = await deliver({
      type: "customer.subscription.updated",
      subscriptionId,
      customerId,
      status: "past_due",
      createdSecondsAgo: 120,
    });

    expect(response.status).toBe(200);
    expect(await subscriptionRow(subscriptionId)).toMatchObject({ status: "active" });
  });

  it("keeps a row when an older deleted event arrives after a newer update", async () => {
    const subscriptionId = `sub_${randomUUID()}`;
    const customerId = `cus_${randomUUID()}`;
    await deliver({
      type: "customer.subscription.updated",
      subscriptionId,
      customerId,
      status: "active",
      createdSecondsAgo: 0,
    });

    const response = await deliver({
      type: "customer.subscription.deleted",
      subscriptionId,
      customerId,
      status: "canceled",
      createdSecondsAgo: 120,
    });

    expect(response.status).toBe(200);
    expect(await subscriptionRow(subscriptionId)).toMatchObject({ status: "active" });
  });

  it("applies a created and an updated event with the same created second as Stripe's current state, and reads it at the pinned version", async () => {
    const options = {
      subscriptionId: `sub_${randomUUID()}`,
      customerId: `cus_${randomUUID()}`,
      createdSecondsAgo: 0,
    };
    // Checkout sends created (incomplete) and updated (active) within a second. Stripe's current
    // state is active, and that is the state the row must end with.
    stripeHolds({ ...options, status: "active" });

    const created = await handleApiRequest(
      signedRequest(
        subscriptionEvent({
          ...options,
          type: "customer.subscription.created",
          status: "incomplete",
        }),
      ),
    );
    const updated = await deliver({ ...options, type: "customer.subscription.updated" });

    expect(created.status).toBe(200);
    expect(updated.status).toBe(200);
    expect(await subscriptionRow(options.subscriptionId)).toMatchObject({ status: "active" });
    expect(stripeCalls.at(-1)).toEqual({
      subscription: options.subscriptionId,
      stripeVersion: stripeApiVersion,
    });
  });

  it("marks the row canceled when Stripe no longer has the subscription", async () => {
    const subscriptionId = `sub_${randomUUID()}`;
    const customerId = `cus_${randomUUID()}`;
    await deliver({
      type: "customer.subscription.created",
      subscriptionId,
      customerId,
      createdSecondsAgo: 10,
    });
    stripeAnswers.set(subscriptionId, { status: 404 });

    const response = await handleApiRequest(
      signedRequest(
        subscriptionEvent({
          type: "customer.subscription.updated",
          subscriptionId,
          customerId,
          status: "active",
        }),
      ),
    );

    expect(response.status).toBe(200);
    expect(await subscriptionRow(subscriptionId)).toMatchObject({ status: "canceled" });
  });

  it("answers 500 and records no event when the Stripe retrieve fails, so Stripe retries", async () => {
    const eventId = `evt_${randomUUID()}`;
    const subscriptionId = `sub_${randomUUID()}`;
    stripeAnswers.set(subscriptionId, { status: 500 });

    const response = await handleApiRequest(
      signedRequest(
        subscriptionEvent({
          type: "customer.subscription.created",
          eventId,
          subscriptionId,
          customerId: `cus_${randomUUID()}`,
        }),
      ),
    );

    expect(response.status).toBe(500);
    expect(await recordedEvent(eventId)).toBeUndefined();
    expect(await subscriptionRow(subscriptionId)).toBeUndefined();
  });

  it("records an event whose payer has no user, answers 200, and writes no row", async () => {
    const eventId = `evt_${randomUUID()}`;
    const subscriptionId = `sub_${randomUUID()}`;
    const options = {
      type: "customer.subscription.created",
      eventId,
      subscriptionId,
      customerId: `cus_${randomUUID()}`,
      payer: randomUUID(),
    };

    const response = await deliver(options);

    expect(response.status).toBe(200);
    expect(await recordedEvent(eventId)).toEqual({ type: "customer.subscription.created" });
    expect(await subscriptionRow(subscriptionId)).toBeUndefined();
  });

  it("records a subscription with no payer_id and writes no row for it", async () => {
    const eventId = `evt_${randomUUID()}`;
    const subscriptionId = `sub_${randomUUID()}`;

    const response = await deliver({
      type: "customer.subscription.created",
      eventId,
      subscriptionId,
      customerId: `cus_${randomUUID()}`,
      payer: null,
    });

    expect(response.status).toBe(200);
    expect(await recordedEvent(eventId)).toEqual({ type: "customer.subscription.created" });
    expect(await subscriptionRow(subscriptionId)).toBeUndefined();
  });
});

describe("Stripe webhook: booking deposits", () => {
  let studentId = "";
  // Each test books its own hour, so no two holds or lessons overlap. The files share one database:
  // each books 1 January of its own year, and api.test.ts books the next two weeks.
  let nextHour = 0;
  const slotStart = () => {
    nextHour += 1;
    return new Date(Date.UTC(new Date().getUTCFullYear() + 5, 0, 1, nextHour));
  };

  beforeAll(async () => {
    const username = `deposit_student_${runId}`;
    const created = await ownerPool.query(
      `select id from app_private.really_create_user($1::citext, $1, null, true, $2::citext, $3)`,
      [username, `${username}@test.com`, `${username}123`],
    );
    studentId = created.rows[0].id;
    await ownerPool.query(`update app_public.users set role = 'student' where id = $1`, [
      studentId,
    ]);
    await ownerPool.query(
      `insert into app_public.student_rates
         (student_id, rate_cents, lesson_duration_minutes, location_type, billing_model)
       values ($1, 6000, 60, 'online', 'single_booking')`,
      [studentId],
    );
  });

  async function hold(start: Date, expiresInMinutes = 31, minutes = 60): Promise<string> {
    const result = await ownerPool.query(
      `insert into app_public.booking_holds
         (student_id, booked_by, scheduled_at, duration_minutes, location_type, deposit_cents, expires_at)
       values ($1, $1, $2, $4, 'online', 2000, now() + make_interval(mins => $3))
       returning id`,
      [studentId, start, expiresInMinutes, minutes],
    );
    return result.rows[0].id;
  }

  function checkoutEvent(
    type: "checkout.session.completed" | "checkout.session.expired",
    holdId: string | null,
    eventId = `evt_${randomUUID()}`,
  ): string {
    return JSON.stringify({
      id: eventId,
      type,
      created: nowSeconds(),
      data: {
        object: {
          id: `cs_${randomUUID()}`,
          payment_status: type === "checkout.session.completed" ? "paid" : "unpaid",
          payment_intent: type === "checkout.session.completed" ? `pi_${holdId}` : null,
          metadata: holdId === null ? {} : { booking_hold_id: holdId },
        },
      },
    });
  }

  async function lessonsAt(start: Date) {
    const result = await ownerPool.query(
      `select l.status, d.amount_cents, d.status as deposit_status, d.stripe_payment_intent_id
         from app_public.lessons l
         left join app_public.lesson_deposits d on d.lesson_id = l.id
        where l.student_id = $1 and l.scheduled_at = $2`,
      [studentId, start],
    );
    return result.rows;
  }

  async function holdExists(holdId: string) {
    const result = await ownerPool.query(`select 1 from app_public.booking_holds where id = $1`, [
      holdId,
    ]);
    return result.rows.length > 0;
  }

  async function slotIsFree(start: Date) {
    const result = await ownerPool.query(`select app_public.booking_slot_is_free($1, 60) as free`, [
      start,
    ]);
    return result.rows[0].free as boolean;
  }

  it("turns a paid hold into a lesson with its deposit, once", async () => {
    const start = slotStart();
    const holdId = await hold(start);
    const event = checkoutEvent("checkout.session.completed", holdId);

    expect((await handleApiRequest(signedRequest(event))).status).toBe(200);
    // A redelivery, and a second event for the same session, change nothing.
    expect((await handleApiRequest(signedRequest(event))).status).toBe(200);
    expect(
      (await handleApiRequest(signedRequest(checkoutEvent("checkout.session.completed", holdId))))
        .status,
    ).toBe(200);

    expect(await lessonsAt(start)).toEqual([
      {
        status: "scheduled",
        amount_cents: 2000,
        deposit_status: "held",
        stripe_payment_intent_id: `pi_${holdId}`,
      },
    ]);
    expect(await holdExists(holdId)).toBe(false);
    expect(await slotIsFree(start)).toBe(false);
  });

  it("books a paid 90-minute hold with its deposit and no bill, which completion makes", async () => {
    const start = slotStart();
    slotStart(); // the lesson runs into the next hour, which no other test may book
    const holdId = await hold(start, 31, 90);

    const response = await handleApiRequest(
      signedRequest(checkoutEvent("checkout.session.completed", holdId)),
    );

    expect(response.status).toBe(200);
    const booked = await ownerPool.query(
      `select l.duration_minutes, d.amount_cents,
              (select count(*)::int from app_public.bill_line_items where lesson_id = l.id) as bills
         from app_public.lessons l
         join app_public.lesson_deposits d on d.lesson_id = l.id
        where l.student_id = $1 and l.scheduled_at = $2`,
      [studentId, start],
    );
    expect(booked.rows).toEqual([{ duration_minutes: 90, amount_cents: 2000, bills: 0 }]);
  });

  it("turns a payment that arrives after its time was taken into credit, once", async () => {
    const start = slotStart();
    const holdId = await hold(start, -1);
    // The hold expired, and the time was booked before the payment arrived.
    await ownerPool.query(
      `insert into app_public.lessons (student_id, scheduled_at, duration_minutes, location_type, status)
       values ($1, $2, 60, 'online', 'scheduled')`,
      [studentId, start],
    );
    const event = checkoutEvent("checkout.session.completed", holdId);

    expect((await handleApiRequest(signedRequest(event))).status).toBe(200);
    expect(
      (await handleApiRequest(signedRequest(checkoutEvent("checkout.session.completed", holdId))))
        .status,
    ).toBe(200);

    // Only the lesson that took the time, with no deposit of this payment.
    expect(await lessonsAt(start)).toEqual([
      {
        status: "scheduled",
        amount_cents: null,
        deposit_status: null,
        stripe_payment_intent_id: null,
      },
    ]);
    expect(await holdExists(holdId)).toBe(false);
    const credits = await ownerPool.query(
      `select amount_cents, created_by from app_public.credits
        where student_id = $1 and reason like 'Deposit for a lesson time that was taken%'`,
      [studentId],
    );
    expect(credits.rows).toEqual([{ amount_cents: 2000, created_by: studentId }]);
  });

  it("releases the hold when its Checkout Session expires", async () => {
    const start = slotStart();
    const holdId = await hold(start);
    expect(await slotIsFree(start)).toBe(false);

    const response = await handleApiRequest(
      signedRequest(checkoutEvent("checkout.session.expired", holdId)),
    );

    expect(response.status).toBe(200);
    expect(await holdExists(holdId)).toBe(false);
    expect(await slotIsFree(start)).toBe(true);
    expect(await lessonsAt(start)).toEqual([]);
  });

  it("records a Checkout event with no booking hold and changes nothing", async () => {
    const eventId = `evt_${randomUUID()}`;

    const response = await handleApiRequest(
      signedRequest(checkoutEvent("checkout.session.completed", null, eventId)),
    );

    expect(response.status).toBe(200);
    expect(await recordedEvent(eventId)).toEqual({ type: "checkout.session.completed" });
  });

  it("makes a second booking of one slot wait for the first, then see its hold", async () => {
    const start = slotStart();
    const first = await ownerPool.connect();
    const second = await ownerPool.connect();
    try {
      await first.query("begin");
      await second.query("begin");
      const firstCheck = await first.query(
        `select app_public.booking_slot_is_free($1, 60) as free`,
        [start],
      );
      expect(firstCheck.rows[0].free).toBe(true);
      // The second check blocks on the first transaction's lock until it commits.
      const secondCheck = second.query(`select app_public.booking_slot_is_free($1, 60) as free`, [
        start,
      ]);
      await first.query(
        `insert into app_public.booking_holds
           (student_id, booked_by, scheduled_at, duration_minutes, location_type, deposit_cents, expires_at)
         values ($1, $1, $2, 60, 'online', 2000, now() + interval '31 minutes')`,
        [studentId, start],
      );
      await first.query("commit");
      expect((await secondCheck).rows[0].free).toBe(false);
      await second.query("rollback");
    } finally {
      first.release();
      second.release();
    }
  });

  it("frees a slot whose hold has expired, though the row remains", async () => {
    const start = slotStart();
    const holdId = await hold(start, -1);

    expect(await holdExists(holdId)).toBe(true);
    expect(await slotIsFree(start)).toBe(true);
  });
});

describe("Stripe webhook: bill payments", () => {
  type BillSessionType =
    | "checkout.session.completed"
    | "checkout.session.expired"
    | "checkout.session.async_payment_succeeded"
    | "checkout.session.async_payment_failed";

  async function issuedBill(totalCents: number): Promise<string> {
    const result = await ownerPool.query(
      `insert into app_public.bills
         (payer_id, bill_number, status, billing_period_start, billing_period_end,
          subtotal_cents, total_cents, issued_at)
       values ($1, app_public.next_bill_number(), 'issued', current_date, current_date, $2, $2, now())
       returning id`,
      [payerId, totalCents],
    );
    return result.rows[0].id;
  }

  /** The event Stripe sends for a bill's session; `paid` is the session's payment_status. */
  function billEvent(
    type: BillSessionType,
    billId: string,
    options: { intent: string; amountCents: number; paid: boolean; eventId?: string },
  ): string {
    return JSON.stringify({
      id: options.eventId ?? `evt_${randomUUID()}`,
      type,
      created: nowSeconds(),
      data: {
        object: {
          id: `cs_${randomUUID()}`,
          payment_status: options.paid ? "paid" : "unpaid",
          payment_intent: options.intent,
          amount_total: options.amountCents,
          metadata: { bill_id: billId },
        },
      },
    });
  }

  const receive = async (body: string) => handleApiRequest(signedRequest(body));
  const intent = () => `pi_${randomUUID()}`;

  async function billStatus(billId: string) {
    const result = await ownerPool.query(`select status from app_public.bills where id = $1`, [
      billId,
    ]);
    return result.rows[0].status;
  }

  async function paymentsFor(reference: string) {
    const result = await ownerPool.query(
      `select p.id, p.amount_cents, p.method, p.payer_id,
              coalesce((select sum(amount_cents) from app_public.payment_allocations
                         where payment_id = p.id), 0)::int as allocated_cents,
              coalesce((select sum(amount_cents) from app_public.credits
                         where source_payment_id = p.id), 0)::int as credited_cents
         from app_public.payments p where p.reference = $1`,
      [reference],
    );
    return result.rows;
  }

  const paymentEmails = async (billId: string) =>
    (
      await ownerPool.query(
        `select j.payload from graphile_worker._private_jobs j
           join graphile_worker._private_tasks t on t.id = j.task_id
          where t.identifier = 'bills__email' and j.payload ->> 'bill_id' = $1
            and j.payload ->> 'kind' = 'payment_failed'`,
        [billId],
      )
    ).rows.map((row) => row.payload);

  it("records a paid card session as a payment toward its bill", async () => {
    const billId = await issuedBill(6000);
    const paymentIntent = intent();

    const response = await receive(
      billEvent("checkout.session.completed", billId, {
        intent: paymentIntent,
        amountCents: 3000,
        paid: true,
      }),
    );

    expect(response.status).toBe(200);
    expect(await paymentsFor(paymentIntent)).toEqual([
      expect.objectContaining({
        amount_cents: 3000,
        method: "card",
        payer_id: payerId,
        allocated_cents: 3000,
        credited_cents: 0,
      }),
    ]);
    expect(await billStatus(billId)).toBe("issued");
  });

  it("marks the bill paid when the payment covers what was open", async () => {
    const billId = await issuedBill(4500);
    const paymentIntent = intent();

    await receive(
      billEvent("checkout.session.completed", billId, {
        intent: paymentIntent,
        amountCents: 4500,
        paid: true,
      }),
    );

    expect(await billStatus(billId)).toBe("paid");
  });

  it("records a payment once when its event is redelivered or arrives under another event id", async () => {
    const billId = await issuedBill(6000);
    const paymentIntent = intent();
    const first = billEvent("checkout.session.completed", billId, {
      intent: paymentIntent,
      amountCents: 3000,
      paid: true,
    });

    await receive(first);
    await receive(first);
    await receive(
      billEvent("checkout.session.async_payment_succeeded", billId, {
        intent: paymentIntent,
        amountCents: 3000,
        paid: true,
      }),
    );

    expect(await paymentsFor(paymentIntent)).toHaveLength(1);
  });

  it("records nothing for a bank payment that is still unpaid, then records it when it succeeds", async () => {
    const billId = await issuedBill(6000);
    const paymentIntent = intent();

    await receive(
      billEvent("checkout.session.completed", billId, {
        intent: paymentIntent,
        amountCents: 6000,
        paid: false,
      }),
    );
    expect(await paymentsFor(paymentIntent)).toEqual([]);

    await receive(
      billEvent("checkout.session.async_payment_succeeded", billId, {
        intent: paymentIntent,
        amountCents: 6000,
        paid: true,
      }),
    );
    expect(await paymentsFor(paymentIntent)).toHaveLength(1);
    expect(await billStatus(billId)).toBe("paid");
  });

  it("records nothing and emails the payer when a bank payment fails", async () => {
    const billId = await issuedBill(6000);
    const paymentIntent = intent();
    const failed = billEvent("checkout.session.async_payment_failed", billId, {
      intent: paymentIntent,
      amountCents: 6000,
      paid: false,
    });

    const response = await receive(failed);
    await receive(failed);

    expect(response.status).toBe(200);
    expect(await paymentsFor(paymentIntent)).toEqual([]);
    expect(await billStatus(billId)).toBe("issued");
    expect(await paymentEmails(billId)).toEqual([{ bill_id: billId, kind: "payment_failed" }]);
  });

  it("records nothing when a bill's session expires", async () => {
    const billId = await issuedBill(6000);
    const paymentIntent = intent();

    await receive(
      billEvent("checkout.session.expired", billId, {
        intent: paymentIntent,
        amountCents: 3000,
        paid: false,
      }),
    );

    expect(await paymentsFor(paymentIntent)).toEqual([]);
  });

  it("turns what exceeds the open balance into credit, when the balance shrank before a bank payment settled", async () => {
    const billId = await issuedBill(6000);
    // Staff took a manual payment of 5000 while the bank payment was settling.
    const manual = await ownerPool.query(
      `insert into app_public.payments (payer_id, payment_number, amount_cents, method)
       values ($1, app_public.next_payment_number(), 5000, 'cash') returning id`,
      [payerId],
    );
    await ownerPool.query(
      `insert into app_public.payment_allocations (payment_id, bill_id, amount_cents)
       values ($1, $2, 5000)`,
      [manual.rows[0].id, billId],
    );
    const paymentIntent = intent();

    const response = await receive(
      billEvent("checkout.session.async_payment_succeeded", billId, {
        intent: paymentIntent,
        amountCents: 3000,
        paid: true,
      }),
    );

    expect(response.status).toBe(200);
    expect(await paymentsFor(paymentIntent)).toEqual([
      expect.objectContaining({ amount_cents: 3000, allocated_cents: 1000, credited_cents: 2000 }),
    ]);
    expect(await billStatus(billId)).toBe("paid");
  });

  it("turns the whole payment into credit when its bill is no longer issued", async () => {
    const billId = await issuedBill(6000);
    await ownerPool.query(
      `update app_public.bills set status = 'void', voided_at = now() where id = $1`,
      [billId],
    );
    const paymentIntent = intent();

    await receive(
      billEvent("checkout.session.completed", billId, {
        intent: paymentIntent,
        amountCents: 3000,
        paid: true,
      }),
    );

    expect(await paymentsFor(paymentIntent)).toEqual([
      expect.objectContaining({ amount_cents: 3000, allocated_cents: 0, credited_cents: 3000 }),
    ]);
    expect(await billStatus(billId)).toBe("void");
  });
});

describe("Stripe webhook: lifetime passes", () => {
  let buyerId = "";

  beforeAll(async () => {
    const username = `pass_buyer_${runId}`;
    const created = await ownerPool.query(
      `select id from app_private.really_create_user($1::citext, $1, null, true, $2::citext, $3)`,
      [username, `${username}@test.com`, `${username}123`],
    );
    buyerId = created.rows[0].id;
    await ownerPool.query(`update app_public.users set role = 'student' where id = $1`, [buyerId]);
  });

  afterAll(async () => {
    refusedCancellations.clear();
  });

  /** A live monthly subscription of the buyer, whose id the test asserts the cancellation against. */
  async function monthlySubscription(): Promise<string> {
    const id = `sub_${randomUUID()}`;
    await ownerPool.query(
      `insert into app_public.subscriptions
         (payer_id, stripe_customer_id, stripe_subscription_id, status, price_id, plan,
          current_period_end, stripe_event_created)
       values ($1, $2, $3, 'active', 'price_test_monthly', 'monthly', now() + interval '30 days', now())`,
      [buyerId, `cus_${randomUUID()}`, id],
    );
    return id;
  }

  type LifetimeSession = {
    sessionId?: string;
    buyer?: string | null;
    paid?: boolean;
    intent?: string | null;
    amountCents?: number | null;
    mode?: string;
    type?: "checkout.session.completed" | "checkout.session.async_payment_succeeded";
    eventId?: string;
  };

  /** The event Stripe sends for a lifetime pass's session; `paid` is the session's payment_status. */
  function lifetimeEvent(options: LifetimeSession): string {
    return JSON.stringify({
      id: options.eventId ?? `evt_${randomUUID()}`,
      type: options.type ?? "checkout.session.completed",
      created: nowSeconds(),
      data: {
        object: {
          id: options.sessionId ?? `cs_${randomUUID()}`,
          mode: options.mode ?? "payment",
          payment_status: options.paid === false ? "unpaid" : "paid",
          payment_intent: options.intent === undefined ? `pi_${randomUUID()}` : options.intent,
          amount_total: options.amountCents === undefined ? 10000 : options.amountCents,
          metadata:
            options.buyer === undefined
              ? { buyer_id: buyerId }
              : options.buyer === null
                ? {}
                : { buyer_id: options.buyer },
        },
      },
    });
  }

  function refundEvent(options: {
    paymentIntent: string;
    amount: number;
    amountRefunded: number;
    eventId?: string;
  }): string {
    return JSON.stringify({
      id: options.eventId ?? `evt_${randomUUID()}`,
      type: "charge.refunded",
      created: nowSeconds(),
      data: {
        object: {
          id: `ch_${randomUUID()}`,
          amount: options.amount,
          amount_refunded: options.amountRefunded,
          payment_intent: options.paymentIntent,
        },
      },
    });
  }

  /**
   * Waits until `count` backends wait behind the `blocker` backend, directly or through another
   * waiter, or until `done` says to stop. pg_locks and pg_blocking_pids show every role's waits,
   * which pg_stat_activity hides from a role that is not the waiter's.
   */
  async function waitForWaiters(blocker: number, count: number, done: () => boolean = () => false) {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (done()) return;
      const waiting = await ownerPool.query(
        `with recursive chain(pid) as (
           select pid from pg_locks where not granted and $1 = any(pg_blocking_pids(pid))
           union
           select l.pid from pg_locks l join chain c on c.pid = any(pg_blocking_pids(l.pid))
            where not l.granted
         )
         select count(*)::int as n from chain`,
        [blocker],
      );
      if (waiting.rows[0].n >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`${count} backends did not come to wait behind backend ${blocker}`);
  }

  async function passRow(sessionId: string) {
    const result = await ownerPool.query(
      `select user_id, stripe_payment_intent_id, amount_cents, revoked_at, monthly_ended_at
         from app_public.lifetime_passes where stripe_checkout_session_id = $1`,
      [sessionId],
    );
    return result.rows[0];
  }

  it("records a paid session as the buyer's pass once, and asks Stripe to end their monthly subscription", async () => {
    const subscriptionId = await monthlySubscription();
    const sessionId = `cs_${randomUUID()}`;
    const event = lifetimeEvent({ sessionId });
    expect(cancelCalls).toHaveLength(0);

    expect((await handleApiRequest(signedRequest(event))).status).toBe(200);

    expect(cancelCalls).toEqual([
      { subscription: subscriptionId, form: { cancel_at_period_end: "true" } },
    ]);
    expect(await passRow(sessionId)).toMatchObject({
      user_id: buyerId,
      stripe_payment_intent_id: JSON.parse(event).data.object.payment_intent,
      amount_cents: 10000,
      revoked_at: null,
    });

    // A redelivery, and a second event for the same session, change nothing and cancel nothing more.
    await handleApiRequest(signedRequest(event));
    await handleApiRequest(signedRequest(lifetimeEvent({ sessionId })));
    expect(await ownerPool.query(`select count(*)::int as n from app_public.lifetime_passes
       where stripe_checkout_session_id = $1`, [sessionId])).toMatchObject({
      rows: [{ n: 1 }],
    });
    expect(cancelCalls).toHaveLength(1);
  });

  it("records nothing for a session that has not paid, and cancels nothing", async () => {
    const sessionId = `cs_${randomUUID()}`;
    await monthlySubscription();

    const response = await handleApiRequest(
      signedRequest(lifetimeEvent({ sessionId, paid: false })),
    );

    expect(response.status).toBe(200);
    expect(await passRow(sessionId)).toBeUndefined();
    expect(cancelCalls).toHaveLength(1);
  });

  it("keeps a paid pass when Stripe refuses the cancellation, and retries the cancellation on redelivery", async () => {
    const sessionId = `cs_${randomUUID()}`;
    const subscriptionId = await monthlySubscription();
    const eventId = `evt_${randomUUID()}`;
    const event = lifetimeEvent({ sessionId, eventId });
    refusedCancellations.add(subscriptionId);

    const response = await handleApiRequest(signedRequest(event));
    refusedCancellations.delete(subscriptionId);
    const callsBefore = cancelCalls.length;

    // The delivery fails so Stripe retries it, but the buyer already holds what they paid for.
    expect(response.status).toBe(502);
    expect(await recordedEvent(eventId)).toBeUndefined();
    expect(await passRow(sessionId)).toMatchObject({ revoked_at: null, monthly_ended_at: null });

    expect((await handleApiRequest(signedRequest(event))).status).toBe(200);
    // The buyer's earlier test subscriptions are live too, so each of them is asked as well.
    expect(cancelCalls.slice(callsBefore)).toContainEqual({
      subscription: subscriptionId,
      form: { cancel_at_period_end: "true" },
    });
    expect(await passRow(sessionId)).toMatchObject({ monthly_ended_at: expect.any(Date) });
  });

  it("asks Stripe about every monthly subscription when it refuses one, and records none ended", async () => {
    const refusedId = await monthlySubscription();
    const acceptedId = await monthlySubscription();
    const sessionId = `cs_${randomUUID()}`;
    const callsBefore = cancelCalls.length;
    refusedCancellations.add(refusedId);

    const response = await handleApiRequest(signedRequest(lifetimeEvent({ sessionId })));
    refusedCancellations.delete(refusedId);

    expect(response.status).toBe(502);
    const asked = cancelCalls.slice(callsBefore).map((c) => c.subscription);
    expect(asked).toContain(refusedId);
    expect(asked).toContain(acceptedId);
    expect(await passRow(sessionId)).toMatchObject({ revoked_at: null, monthly_ended_at: null });
  });

  it("records no pass for a session that does not say it is a payment", async () => {
    const sessionId = `cs_${randomUUID()}`;
    const body = JSON.parse(lifetimeEvent({ sessionId }));
    delete body.data.object.mode;

    expect((await handleApiRequest(signedRequest(JSON.stringify(body)))).status).toBe(200);
    expect(await passRow(sessionId)).toBeUndefined();
  });

  it("revokes a pass whose full refund arrived before its payment, and keeps it revoked on replay", async () => {
    const sessionId = `cs_${randomUUID()}`;
    const intent = `pi_${randomUUID()}`;
    const subscriptionId = await monthlySubscription();
    const callsBefore = cancelCalls.length;
    const refund = refundEvent({ paymentIntent: intent, amount: 10000, amountRefunded: 10000 });

    await handleApiRequest(signedRequest(refund));
    expect((await handleApiRequest(signedRequest(lifetimeEvent({ sessionId, intent })))).status).toBe(
      200,
    );
    const revokedAt = (await passRow(sessionId)).revoked_at;
    expect(revokedAt).toEqual(expect.any(Date));

    // The same refund again, and a second refund event for the payment, leave the timestamp alone.
    await handleApiRequest(signedRequest(refund));
    await handleApiRequest(
      signedRequest(refundEvent({ paymentIntent: intent, amount: 10000, amountRefunded: 10000 })),
    );
    expect((await passRow(sessionId)).revoked_at).toEqual(revokedAt);
    // A refunded pass does not end the buyer's monthly subscription.
    expect(cancelCalls.slice(callsBefore).map((c) => c.subscription)).not.toContain(subscriptionId);
  });

  it("revokes a pass whose full refund is delivered while the pass is being recorded", async () => {
    const sessionId = `cs_${randomUUID()}`;
    const intent = `pi_${randomUUID()}`;
    // A second connection holds an uncommitted row for the session, so the completion's insert
    // waits on it mid-transaction, the moment an overlapping refund would miss the pass.
    const blocker = await ownerPool.connect();
    try {
      const blockerPid: number = (await blocker.query("select pg_backend_pid() as pid")).rows[0].pid;
      await blocker.query("begin");
      await blocker.query(
        `insert into app_public.lifetime_passes
           (user_id, stripe_checkout_session_id, stripe_payment_intent_id, amount_cents)
         values ($1, $2, $3, 10000)`,
        [buyerId, sessionId, intent],
      );
      const completion = handleApiRequest(signedRequest(lifetimeEvent({ sessionId, intent })));
      await waitForWaiters(blockerPid, 1);
      let refundSettled = false;
      const refund = handleApiRequest(
        signedRequest(refundEvent({ paymentIntent: intent, amount: 10000, amountRefunded: 10000 })),
      ).finally(() => {
        refundSettled = true;
      });
      // The refund either finishes while the completion waits, or waits on the completion itself.
      await waitForWaiters(blockerPid, 2, () => refundSettled);
      await blocker.query("rollback");

      expect((await completion).status).toBe(200);
      expect((await refund).status).toBe(200);
    } finally {
      blocker.release();
    }
    expect(await passRow(sessionId)).toMatchObject({ revoked_at: expect.any(Date) });
  });

  it("takes a pass back when its payment is refunded in full, and keeps it on a partial refund", async () => {
    const partialSession = `cs_${randomUUID()}`;
    const fullSession = `cs_${randomUUID()}`;
    const partialIntent = `pi_${randomUUID()}`;
    const fullIntent = `pi_${randomUUID()}`;
    await handleApiRequest(
      signedRequest(lifetimeEvent({ sessionId: partialSession, intent: partialIntent })),
    );
    await handleApiRequest(
      signedRequest(lifetimeEvent({ sessionId: fullSession, intent: fullIntent })),
    );
    expect(await passRow(partialSession)).toMatchObject({ revoked_at: null });

    const partial = await handleApiRequest(
      signedRequest(refundEvent({ paymentIntent: partialIntent, amount: 10000, amountRefunded: 4000 })),
    );
    expect(partial.status).toBe(200);
    expect(await passRow(partialSession)).toMatchObject({ revoked_at: null });

    const full = await handleApiRequest(
      signedRequest(refundEvent({ paymentIntent: fullIntent, amount: 10000, amountRefunded: 10000 })),
    );
    expect(full.status).toBe(200);
    expect(await passRow(fullSession)).toMatchObject({ revoked_at: expect.any(Date) });

    // A second full refund event for the payment changes nothing on a pass that is already revoked.
    await handleApiRequest(
      signedRequest(refundEvent({ paymentIntent: fullIntent, amount: 10000, amountRefunded: 10000 })),
    );
    expect(await ownerPool.query(`select count(*)::int as n from app_public.lifetime_passes
       where stripe_payment_intent_id = $1 and revoked_at is not null`, [fullIntent])).toMatchObject({
      rows: [{ n: 1 }],
    });
  });

  it("answers 200 for a full refund that names no recorded pass, and records the event", async () => {
    const eventId = `evt_${randomUUID()}`;

    const response = await handleApiRequest(
      signedRequest(
        refundEvent({ paymentIntent: `pi_${randomUUID()}`, amount: 10000, amountRefunded: 10000, eventId }),
      ),
    );

    expect(response.status).toBe(200);
    expect(await recordedEvent(eventId)).toEqual({ type: "charge.refunded" });
  });

  it("records a lifetime session that finished paying later, and only then, once", async () => {
    const sessionId = `cs_${randomUUID()}`;
    const intent = `pi_${randomUUID()}`;

    // The completion arrives unpaid (a bank payment still settling): no access yet.
    expect(
      (await handleApiRequest(signedRequest(lifetimeEvent({ sessionId, intent, paid: false })))).status,
    ).toBe(200);
    expect(await passRow(sessionId)).toBeUndefined();

    const settled = lifetimeEvent({ sessionId, intent, type: "checkout.session.async_payment_succeeded" });
    expect((await handleApiRequest(signedRequest(settled))).status).toBe(200);
    expect(await passRow(sessionId)).toMatchObject({ revoked_at: null });

    await handleApiRequest(signedRequest(settled));
    expect(await ownerPool.query(`select count(*)::int as n from app_public.lifetime_passes
       where stripe_checkout_session_id = $1`, [sessionId])).toMatchObject({ rows: [{ n: 1 }] });
  });
});
