import { createHmac, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import pg from "pg";
import { stripeApiVersion } from "../services/stripe.js";
import { handleApiRequest } from "./apiHandler.js";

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
  // Each test books its own hour, a year out, so no two tests' holds or lessons overlap.
  let nextHour = 0;
  const slotStart = () => {
    nextHour += 1;
    return new Date(Date.UTC(new Date().getUTCFullYear() + 1, 0, 1, nextHour));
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
