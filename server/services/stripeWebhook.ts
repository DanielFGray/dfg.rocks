import {
  Clock,
  Config,
  Context,
  Effect,
  Layer,
  Option,
  Redacted,
  Result,
  Schema as S,
} from "effect";
import { sql } from "kysely";
import { Hex } from "effect/encoding";
import { makeAddJob } from "../addJob.js";
import { OwnerPool } from "../pools.js";
import { runnerOn, toDatabaseError } from "@danielfgray/stompbox/db";
import type { DB } from "../../generated/db.js";
import { Schema } from "effect";
import { Stripe, StripeSubscription } from "./stripe.js";
import { notConfigured } from "./stripeErrors.js";
import { Denied } from "../../shared/api/errors.js";

// Stripe signs each delivery with a timestamp and rejects a signature older than this many seconds.
const toleranceSeconds = 300;

// The subscription events the webhook applies. Any other type is recorded and answered 200.
const SubscriptionEventType = S.Literals([
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
]);

// `created` is the event's Unix-seconds time (docs.stripe.com/api/events/object: "Measured in
// seconds since the Unix epoch"). It orders deliveries, which Stripe does not.
const SubscriptionEvent = S.Struct({
  id: S.String,
  type: SubscriptionEventType,
  created: S.Finite,
  data: S.Struct({ object: StripeSubscription }),
});

// The Checkout events the webhook applies. A booking deposit's session (booking_hold_id) confirms
// its hold when paid and releases it when expired. A bill's session (bill_id) records a payment
// when it settles: at once for a card, days later for a bank account (the async events). A lifetime
// pass's session (buyer_id) records the pass when the payment settles. Other sessions
// (subscriptions) are only recorded.
const CheckoutEventType = S.Literals([
  "checkout.session.completed",
  "checkout.session.expired",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
]);

const CheckoutEvent = S.Struct({
  id: S.String,
  type: CheckoutEventType,
  data: S.Struct({
    object: S.Struct({
      id: S.String,
      // Only a booking deposit's session needs these; a subscription's session is only recorded.
      // A lifetime pass's session needs the payment mode, which is always "payment" for one.
      mode: S.optional(S.NullOr(S.String)),
      payment_status: S.optional(S.String),
      payment_intent: S.optional(S.NullOr(S.String)),
      // What Stripe charged, in cents.
      amount_total: S.optional(S.NullOr(S.Finite)),
      metadata: S.optional(S.NullOr(S.Record(S.String, S.String))),
    }),
  }),
});
type CheckoutEvent = typeof CheckoutEvent.Type;

// The Charge object of a refund (docs.stripe.com/api/charges/object): the payment it refunds and
// how much of it has been refunded so far. `payment_intent` is null for a charge with no payment
// behind it, which no lifetime pass's charge is.
const ChargeEventType = S.Literals(["charge.refunded"]);

const ChargeEvent = S.Struct({
  id: S.String,
  type: ChargeEventType,
  created: S.Finite,
  data: S.Struct({
    object: S.Struct({
      id: S.String,
      amount: S.Finite,
      amount_refunded: S.Finite,
      payment_intent: S.NullOr(S.String),
    }),
  }),
});
type ChargeEvent = typeof ChargeEvent.Type;

// Every event has an id and a type. The type decides whether the full event is decoded.
const Envelope = S.Struct({ id: S.String, type: S.String });

// Fatal on invalid UTF-8, so a body that is not text is refused after its signature is checked.
// A leading byte-order mark is stripped, which is harmless: the signature already covered it.
const utf8 = new TextDecoder("utf-8", { fatal: true });

const malformed = (message: string) => new Denied({ message });

/**
 * Checks the Stripe-Signature header against the raw request bytes, as Stripe specifies: the
 * header holds `t=<unix seconds>` and one or more `v1=<hex HMAC-SHA256>`, and each HMAC covers the
 * bytes of `<t>.` followed by the body bytes. Working on bytes keeps any byte the text decoder
 * would change inside the signed data.
 */
const verifySignature = Effect.fnUntraced(function* (
  secret: Redacted.Redacted<string>,
  body: Uint8Array,
  header: string | undefined,
) {
  if (header === undefined) {
    return yield* malformed("Stripe-Signature header is missing");
  }
  const fields = header.split(",").flatMap((part) => {
    const [name, value] = part.split("=", 2);
    return name !== undefined && value !== undefined ? [{ name, value }] : [];
  });
  const timestamp = fields.find((field) => field.name === "t")?.value;
  const signatures = fields.filter((field) => field.name === "v1").map((field) => field.value);
  if (timestamp === undefined || !/^\d+$/.test(timestamp) || signatures.length === 0) {
    return yield* malformed("Stripe-Signature header is malformed");
  }

  const nowSeconds = (yield* Clock.currentTimeMillis) / 1000;
  if (Math.abs(nowSeconds - Number(timestamp)) > toleranceSeconds) {
    return yield* malformed("Stripe event timestamp is outside the tolerance");
  }

  const key = yield* Effect.tryPromise(() =>
    crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(Redacted.value(secret)),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    ),
  ).pipe(Effect.orDie);
  const prefix = new TextEncoder().encode(`${timestamp}.`);
  const signed = new Uint8Array(prefix.length + body.length);
  signed.set(prefix);
  signed.set(body, prefix.length);
  // crypto.subtle.verify compares in constant time. A signature that is not hex cannot match.
  const matches = yield* Effect.forEach(signatures, (hex) => {
    const bytes = Hex.decode(hex);
    return Result.isSuccess(bytes)
      ? Effect.tryPromise(() =>
          crypto.subtle.verify("HMAC", key, new Uint8Array(bytes.success), signed),
        ).pipe(Effect.orDie)
      : Effect.succeed(false);
  });
  if (!matches.some(Boolean)) {
    return yield* malformed("No Stripe signature matches the request body");
  }
});

type SubscriptionEventValue = typeof SubscriptionEvent.Type;
type SubscriptionWrite = {
  readonly event: SubscriptionEventValue;
  readonly object: typeof StripeSubscription.Type;
};

/** Applies Stripe's webhook events to app_public.subscriptions, once per event id. */
export class StripeWebhook extends Context.Service<StripeWebhook>()("dfg-rocks/stripeWebhook", {
  make: Effect.gen(function* () {
    // The pool is bound here, so the service's methods stay free of
    // OwnerPool in their context: the webhook handler calls them where no
    // pool is provided.
    const pool = yield* OwnerPool;
    const owner = runnerOn<DB, never>(Effect.succeed(pool));
    const inOwnerTransaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      pool.withTransaction(effect).pipe(toDatabaseError);
    const addJob = makeAddJob(pool);
    const stripe = yield* Stripe;

    // The row takes the subscription as Stripe holds it now, not the copy inside the event. A
    // delivery can be a snapshot from before a later change, so the event's copy may be stale.
    // A subscription Stripe no longer has (404) is written as canceled, from the event's ids.
    const latestState = Effect.fnUntraced(function* (event: SubscriptionEventValue) {
      const latest = yield* stripe.retrieveSubscription(event.data.object.id);
      return Option.match(latest, {
        onNone: () => ({ ...event.data.object, status: "canceled" }),
        onSome: (object) => object,
      });
    });

    // Upserts on the Stripe subscription id. A row is overwritten by an event created no earlier
    // than the event that wrote it, so an older delivery cannot undo a newer one. Equal times (two
    // events in the same second) write the current state, which is the same either way. One
    // statement inserts only when the payer still has a user, so a user deleted meanwhile cannot
    // fail the foreign key.
    const applySubscription = Effect.fnUntraced(function* (write: SubscriptionWrite) {
      const { event, object } = write;
      const payerId = object.metadata.payer_id;
      if (payerId === undefined) {
        return yield* Effect.logWarning(
          "Stripe subscription has no payer_id; the event is recorded and no row is written",
          { event: event.id, subscription: object.id },
        );
      }
      const item = object.items.data[0];
      // One row built from the subscription's values, selected only while the payer's user exists.
      const written = yield* owner.all(SubscriptionWrittenRow, (k) => {
        const source = k
          .selectNoFrom((eb) => [
            eb.val(payerId).as("payer_id"),
            eb.val(object.customer).as("stripe_customer_id"),
            eb.val(object.id).as("stripe_subscription_id"),
            eb.val(object.status).as("status"),
            eb.val(item.price.id).as("price_id"),
            eb.val(item.price.metadata.plan ?? null).as("plan"),
            eb.val(new Date(item.current_period_end * 1000)).as("current_period_end"),
            eb.val(object.cancel_at_period_end).as("cancel_at_period_end"),
            eb.val(new Date(event.created * 1000)).as("stripe_event_created"),
          ])
          .where((eb) =>
            eb.exists(eb.selectFrom("app_public.users").select("id").where("id", "=", payerId)),
          );
        return k
          .insertInto("app_public.subscriptions")
          .columns([
            "payer_id",
            "stripe_customer_id",
            "stripe_subscription_id",
            "status",
            "price_id",
            "plan",
            "current_period_end",
            "cancel_at_period_end",
            "stripe_event_created",
          ])
          .expression(source)
          .onConflict((oc) =>
            oc
              .column("stripe_subscription_id")
              .doUpdateSet((eb) => ({
                stripe_customer_id: eb.ref("excluded.stripe_customer_id"),
                status: eb.ref("excluded.status"),
                price_id: eb.ref("excluded.price_id"),
                plan: eb.ref("excluded.plan"),
                current_period_end: eb.ref("excluded.current_period_end"),
                cancel_at_period_end: eb.ref("excluded.cancel_at_period_end"),
                stripe_event_created: eb.ref("excluded.stripe_event_created"),
              }))
              .where((eb) =>
                eb(
                  "app_public.subscriptions.stripe_event_created",
                  "<=",
                  eb.ref("excluded.stripe_event_created"),
                ),
              ),
          )
          .returning("id");
      });
      if (written.length > 0) {
        return;
      }
      // No row was written: either the payer has no user, or the stored row is newer than this event.
      const payer = yield* owner.all(SubscriptionPayerRow, (k) =>
        k.selectFrom("app_public.users").select("id").where("id", "=", payerId),
      );
      if (payer.length === 0) {
        return yield* Effect.logWarning("Stripe subscription payer has no user; not written", {
          event: event.id,
          subscription: object.id,
          payer_id: payerId,
        });
      }
      yield* Effect.logInfo("Stripe event is older than the stored subscription; not written", {
        event: event.id,
        subscription: object.id,
      });
    });

    /**
     * A paid deposit turns its hold into a lesson; an expired session releases the hold. Both are
     * idempotent: a hold that is already gone changes nothing.
     */
    const applyBookingCheckout = Effect.fnUntraced(function* (event: CheckoutEvent) {
      const session = event.data.object;
      const holdId = session.metadata?.booking_hold_id;
      if (holdId === undefined) return;
      if (event.type === "checkout.session.expired") {
        yield* owner.exec((k) => k.deleteFrom("app_public.booking_holds").where("id", "=", holdId));
        return;
      }
      if (session.payment_status !== "paid" || session.payment_intent == null) {
        return yield* Effect.logWarning("Stripe deposit session completed unpaid; hold kept", {
          event: event.id,
          session: session.id,
        });
      }
      const paymentIntent = session.payment_intent;
      const confirmed = yield* owner.maybe(ConfirmedHoldRow, (k) =>
        k
          .selectFrom(
            sql<ConfirmedHold>`app_private.confirm_booking_hold(${holdId}, ${paymentIntent})`.as(
              "confirmed",
            ),
          )
          .select(["confirmed.lesson_id", "confirmed.credit_id"]),
      );
      if (Option.isNone(confirmed)) {
        yield* Effect.logWarning("Stripe deposit paid for a hold that is gone", {
          event: event.id,
          hold: holdId,
          payment_intent: paymentIntent,
        });
      } else if (confirmed.value.credit_id !== null) {
        yield* Effect.logWarning("Stripe deposit paid after its time was taken; it became credit", {
          event: event.id,
          hold: holdId,
          payment_intent: paymentIntent,
          credit: confirmed.value.credit_id,
        });
      }
    });

    /**
     * A bill's Checkout Session. Once it is paid the payment is recorded, through the SQL function
     * that is idempotent on the payment intent. A bank payment is unpaid when the session
     * completes: nothing is recorded until `async_payment_succeeded`. A failed bank payment
     * records nothing and emails the payer. An expired session changes nothing.
     */
    const applyBillCheckout = Effect.fnUntraced(function* (event: CheckoutEvent, billId: string) {
      const session = event.data.object;
      if (event.type === "checkout.session.expired") return;
      if (event.type === "checkout.session.async_payment_failed") {
        yield* addJob(
          "bills__email",
          { bill_id: billId, kind: "payment_failed" },
          { jobKey: `bills__email:payment_failed:${session.id}` },
        );
        return;
      }
      if (session.payment_status !== "paid") {
        return yield* Effect.logInfo("Stripe bill session completed unpaid; waiting for the bank", {
          event: event.id,
          session: session.id,
        });
      }
      const paymentIntent = session.payment_intent;
      const amountCents = session.amount_total;
      if (paymentIntent == null || amountCents == null || amountCents <= 0) {
        return yield* Effect.logError("Stripe bill session is paid with no payment to record", {
          event: event.id,
          session: session.id,
        });
      }
      yield* owner.maybe(RecordedPaymentRow, (k) =>
        k.selectNoFrom(
          sql<string>`app_private.record_checkout_payment(${billId}::uuid, ${paymentIntent}, ${amountCents}::integer)`.as(
            "id",
          ),
        ),
      );
    });

    /**
     * A lifetime pass's confirmed payment: the buyer, the session that sold it and the payment
     * that collected it. None when the event is not a paid completion of a session the app opened
     * with buyer_id metadata: the other session kinds carry their own keys (booking_hold_id,
     * bill_id), and an unpaid completion waits for a later event that names the payment paid.
     */
    const lifetimePaymentOf = (event: CheckoutEvent): Option.Option<LifetimePayment> => {
      const session = event.data.object;
      const buyerId = session.metadata?.buyer_id;
      if (buyerId === undefined) return Option.none();
      if (
        event.type !== "checkout.session.completed" &&
        event.type !== "checkout.session.async_payment_succeeded"
      ) {
        return Option.none();
      }
      // Only a one-time purchase is a pass; a session that says otherwise is not one of ours.
      if (session.mode !== "payment") return Option.none();
      if (session.payment_status !== "paid" || session.payment_intent == null) {
        return Option.none();
      }
      const amountCents = session.amount_total;
      if (amountCents == null || amountCents <= 0) return Option.none();
      return Option.some({
        buyerId,
        sessionId: session.id,
        paymentIntent: session.payment_intent,
        amountCents,
      });
    };

    type LifetimePayment = {
      readonly buyerId: string;
      readonly sessionId: string;
      readonly paymentIntent: string;
      readonly amountCents: number;
    };

    /**
     * Asks Stripe to stop renewing every live monthly subscription of a recorded pass's buyer: the
     * pass opens the content for good, so a renewal would only charge again for what the buyer now
     * owns. It runs after the pass is recorded and outside any database transaction, as the webhook
     * orders its Stripe calls. It does nothing for a revoked pass or one whose request was made.
     * When Stripe refuses any of them, the delivery fails after all were asked, so Stripe retries
     * the event and these calls, while the recorded pass keeps the buyer's access. monthly_ended_at
     * is set only when every call succeeded.
     */
    const endMonthlySubscriptions = Effect.fnUntraced(function* (payment: LifetimePayment) {
      const owed = yield* owner.all(PassWrittenRow, (k) =>
        k
          .selectFrom("app_public.lifetime_passes")
          .select("id")
          .where("stripe_checkout_session_id", "=", payment.sessionId)
          .where("revoked_at", "is", null)
          .where("monthly_ended_at", "is", null),
      );
      if (owed.length === 0) return;
      const rows = yield* owner.all(LiveMonthlyRow, (k) =>
        k
          .selectFrom("app_public.subscriptions")
          .select(["stripe_subscription_id"])
          .where("payer_id", "=", payment.buyerId)
          // plan is null on a row whose price carried no plan metadata; the app has sold only the
          // monthly plan, so such a row is monthly too.
          .where((eb) => eb.or([eb("plan", "=", "monthly"), eb("plan", "is", null)]))
          .where(sql<boolean>`app_public.subscription_is_live(status, current_period_end)`),
      );
      // Every subscription is asked on every attempt, so one that Stripe always refuses (deleted
      // there while the local row still says live) cannot keep the others renewing.
      const outcomes = yield* Effect.forEach(rows, (row) =>
        stripe.cancelSubscriptionAtPeriodEnd(row.stripe_subscription_id).pipe(
          Effect.tap(() =>
            Effect.logInfo("Lifetime pass buyer's subscription set to end at its period end", {
              subscription: row.stripe_subscription_id,
              buyer_id: payment.buyerId,
            }),
          ),
          Effect.tapError((error) =>
            Effect.logWarning("Stripe refused to end a lifetime pass buyer's subscription", {
              subscription: row.stripe_subscription_id,
              buyer_id: payment.buyerId,
              error,
            }),
          ),
          Effect.result,
        ),
      );
      const refused = outcomes.find(Result.isFailure);
      if (refused !== undefined) {
        return yield* refused.failure;
      }
      yield* owner.exec((k) =>
        k
          .updateTable("app_public.lifetime_passes")
          .set({ monthly_ended_at: sql`now()` })
          .where("id", "=", owed[0]!.id),
      );
    });

    const LiveMonthlyRow = Schema.Struct({ stripe_subscription_id: Schema.String });

    /**
     * Holds one payment's pass and refund writers apart until the transaction ends. Under read
     * committed, a pass insert and a refund that overlap each miss the other's uncommitted row, so
     * both commit and the pass stays unrevoked. With this lock taken first, the later writer's
     * statements start after the earlier one commits, and see its row.
     */
    const lockPayment = (paymentIntent: string) =>
      owner.exec((k) =>
        k.selectNoFrom(
          sql`pg_advisory_xact_lock(hashtext('app_public.lifetime_passes'), hashtext(${paymentIntent}))`.as(
            "locked",
          ),
        ),
      );

    /**
     * Records the pass once, by the session id: a redelivered event, or a second event for the same
     * session, matches the unique session id and changes nothing. The insert runs only while the
     * buyer still has a user, so a buyer deleted meanwhile cannot fail the foreign key.
     */
    const recordLifetimePass = Effect.fnUntraced(function* (payment: LifetimePayment) {
      yield* lockPayment(payment.paymentIntent);
      const written = yield* owner.all(PassWrittenRow, (k) => {
        const source = k
          .selectNoFrom((eb) => [
            eb.val(payment.buyerId).as("user_id"),
            eb.val(payment.sessionId).as("stripe_checkout_session_id"),
            eb.val(payment.paymentIntent).as("stripe_payment_intent_id"),
            eb.val(payment.amountCents).as("amount_cents"),
            // A full refund that arrived before this event leaves the pass revoked from the start.
            sql<Date | null>`(select refunded_at from app_private.refunded_payments
              where stripe_payment_intent_id = ${payment.paymentIntent})`.as("revoked_at"),
          ])
          .where((eb) =>
            eb.exists(eb.selectFrom("app_public.users").select("id").where("id", "=", payment.buyerId)),
          );
        return k
          .insertInto("app_public.lifetime_passes")
          .columns([
            "user_id",
            "stripe_checkout_session_id",
            "stripe_payment_intent_id",
            "amount_cents",
            "revoked_at",
          ])
          .expression(source)
          .onConflict((oc) => oc.column("stripe_checkout_session_id").doNothing())
          .returning("id");
      });
      if (written.length > 0) {
        yield* Effect.logInfo("Lifetime pass recorded", {
          session: payment.sessionId,
          buyer_id: payment.buyerId,
        });
        return;
      }
      // No row was written: either a concurrent delivery recorded this session already, or the
      // buyer has no user for the foreign key.
      const existing = yield* owner.maybe(PassWrittenRow, (k) =>
        k
          .selectFrom("app_public.lifetime_passes")
          .select("id")
          .where("stripe_checkout_session_id", "=", payment.sessionId),
      );
      if (Option.isSome(existing)) {
        yield* Effect.logInfo("Lifetime pass was already recorded", {
          session: payment.sessionId,
        });
        return;
      }
      yield* Effect.logWarning("Lifetime pass payment has no buyer user; not written", {
        event_session: payment.sessionId,
        buyer_id: payment.buyerId,
      });
    });

    const PassWrittenRow = Schema.Struct({ id: Schema.String });

    /**
     * A refund of a pass's payment. A refund in full (amount_refunded = amount) takes the access
     * back by setting revoked_at, once, and remembers the payment, so a pass recorded by a later
     * event for the same payment is born revoked. A partial refund changes nothing.
     */
    const applyChargeRefund = Effect.fnUntraced(function* (event: ChargeEvent) {
      const charge = event.data.object;
      const paymentIntent = charge.payment_intent;
      if (paymentIntent === null) {
        return yield* Effect.logWarning("Stripe refund names no payment intent; nothing revoked", {
          event: event.id,
          charge: charge.id,
        });
      }
      if (charge.amount_refunded < charge.amount) {
        return yield* Effect.logInfo("Stripe refund is partial; the pass stands", {
          event: event.id,
          charge: charge.id,
        });
      }
      yield* lockPayment(paymentIntent);
      yield* owner.exec((k) =>
        k
          .insertInto("app_private.refunded_payments")
          .values({ stripe_payment_intent_id: paymentIntent })
          .onConflict((oc) => oc.column("stripe_payment_intent_id").doNothing()),
      );
      const revoked = yield* owner.all(LivePassRow, (k) =>
        k
          .updateTable("app_public.lifetime_passes")
          .set({ revoked_at: sql`now()` })
          .where("stripe_payment_intent_id", "=", paymentIntent)
          .where("revoked_at", "is", null)
          .returning("id"),
      );
      yield* Effect.logInfo(
        revoked.length > 0
          ? "Lifetime pass revoked by a full refund"
          : "Stripe refund names no live pass; the payment is remembered",
        { event: event.id, charge: charge.id },
      );
    });

    const LivePassRow = Schema.Struct({ id: Schema.String });

    return {
      /**
       * Verifies and applies one delivery. The event id is inserted in the same transaction as the
       * event's effect: a redelivered id matches the existing row and changes nothing. A replayed id
       * is answered before any Stripe call, so a replay costs no request.
       */
      receive: Effect.fn("StripeWebhook.receive")(function* (body: Uint8Array, signature: string | undefined) {
        const secret = yield* Config.Redacted("STRIPE_WEBHOOK_SECRET").pipe(
          Effect.mapError(notConfigured),
        );
        yield* verifySignature(secret, body, signature);

        // Decoded only after the signature passes, from the same bytes that were signed.
        const text = yield* Effect.try({
          try: () => utf8.decode(body),
          catch: () => malformed("Stripe event body is not UTF-8"),
        });
        const envelope = yield* S.decodeEffect(S.fromJsonString(Envelope))(text).pipe(
          Effect.mapError(() => malformed("Stripe event is not valid JSON")),
        );
        const subscription = S.is(SubscriptionEventType)(envelope.type)
          ? Option.some(
              yield* S.decodeEffect(S.fromJsonString(SubscriptionEvent))(text).pipe(
                Effect.mapError(() => malformed("Stripe subscription event does not match")),
              ),
            )
          : Option.none();
        const checkout = S.is(CheckoutEventType)(envelope.type)
          ? Option.some(
              yield* S.decodeEffect(S.fromJsonString(CheckoutEvent))(text).pipe(
                Effect.mapError(() => malformed("Stripe checkout event does not match")),
              ),
            )
          : Option.none();
        const charge = S.is(ChargeEventType)(envelope.type)
          ? Option.some(
              yield* S.decodeEffect(S.fromJsonString(ChargeEvent))(text).pipe(
                Effect.mapError(() => malformed("Stripe charge event does not match")),
              ),
            )
          : Option.none();

        const alreadyRecorded = yield* inOwnerTransaction(
          Effect.map(
            owner.all(SubscriptionEventIdRow, (k) =>
              k.selectFrom("app_private.stripe_events").select("id").where("id", "=", envelope.id),
            ),
            (rows) => rows.length > 0,
          ),
        );
        if (alreadyRecorded) {
          yield* Effect.logInfo("Stripe event already applied", { event: envelope.id });
          return;
        }

        // Stripe is called before the transaction opens: no HTTP call runs inside a database
        // transaction. A failed call throws here, so the event id is never recorded and Stripe retries.
        const write: Option.Option<SubscriptionWrite> = Option.isSome(subscription)
          ? Option.some({
              event: subscription.value,
              object: yield* latestState(subscription.value),
            })
          : Option.none();
        const lifetimePayment = Option.isSome(checkout)
          ? lifetimePaymentOf(checkout.value)
          : Option.none();
        if (Option.isSome(lifetimePayment)) {
          // The paid pass is recorded before anything else is asked of Stripe, so an unrelated
          // failure cannot leave a charged buyer without access. The record is idempotent by
          // session id, which makes a retried delivery safe.
          yield* inOwnerTransaction(recordLifetimePass(lifetimePayment.value));
          yield* endMonthlySubscriptions(lifetimePayment.value);
        }

        yield* inOwnerTransaction(
          Effect.gen(function* () {
            // The insert is the authority for concurrent deliveries of one id: only one of them
            // gets a row back.
            const recorded = yield* owner.all(SubscriptionWrittenRow, (k) =>
              k
                .insertInto("app_private.stripe_events")
                .values({ id: envelope.id, type: envelope.type })
                .onConflict((oc) => oc.column("id").doNothing())
                .returning("id"),
            );
            if (recorded.length === 0) {
              yield* Effect.logInfo("Stripe event already applied", { event: envelope.id });
              return;
            }
            if (Option.isSome(write)) {
              yield* applySubscription(write.value);
            }
            if (Option.isSome(charge)) {
              yield* applyChargeRefund(charge.value);
            }
            // A confirmed lifetime payment is already recorded, before the Stripe call above.
            if (Option.isSome(checkout) && Option.isNone(lifetimePayment)) {
              const session = checkout.value.data.object;
              if (session.metadata?.buyer_id !== undefined) {
                yield* Effect.logInfo(
                  "Stripe lifetime session is not a confirmed payment; nothing recorded",
                  { event: envelope.id, session: session.id, type: envelope.type },
                );
              } else {
                const billId = session.metadata?.bill_id;
                yield* billId === undefined
                  ? applyBookingCheckout(checkout.value)
                  : applyBillCheckout(checkout.value, billId);
              }
            }
          }),
        );
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

const SubscriptionWrittenRow = Schema.Struct({ id: Schema.String });

const RecordedPaymentRow = Schema.Struct({ id: Schema.String });

const ConfirmedHoldRow = Schema.Struct({
  lesson_id: Schema.NullOr(Schema.String),
  credit_id: Schema.NullOr(Schema.String),
});
type ConfirmedHold = (typeof ConfirmedHoldRow)["Encoded"];

const SubscriptionPayerRow = Schema.Struct({ id: Schema.String });

const SubscriptionEventIdRow = Schema.Struct({ id: Schema.String });
