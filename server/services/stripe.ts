import {
  Cause,
  Clock,
  Config,
  Context,
  Duration,
  Effect,
  Layer,
  Match,
  Option,
  Redacted,
  Ref,
  Schema as S,
} from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { sql } from "kysely";
import {
  CheckoutEligibility,
  PayerRelation,
  SubscriptionPlan,
  type LifetimePassView,
  type MySubscriptionResponse,
  type PlanPrice,
  type SubscriptionView,
} from "../../shared/api/subscriptions.js";
import { planPrices } from "../../shared/pricing.js";
import { visitorDb } from "@danielfgray/stompbox/visitor";
import { notConfigured } from "./stripeErrors.js";
import { Conflict, Forbidden, NotFound, ServiceUnavailable } from "@danielfgray/stompbox/http";
import { BadGateway } from "../../shared/api/errors.js";
import type { DB } from "../../generated/db.js";

export const stripeApi = "https://api.stripe.com/v1";

/**
 * The API version every call sends in `Stripe-Version`, and the version the webhook endpoint in
 * Stripe must use. Pinned so responses and webhook payloads do not follow the account default:
 * the webhook decodes the subscription shape this version defines. Design: docs/design/runtime.md.
 */
const visitor = visitorDb<DB>();

export const stripeApiVersion = "2026-10-28.endive";

// Stripe's responses carry many more fields; only these are used.
const HostedPage = S.Struct({ url: S.String });
const CheckoutSession = S.Struct({ id: S.String, url: S.String });
const ExpiredSession = S.Struct({ id: S.String });

// The fields a subscription update answers with; only the id is used.
const CancelledSubscription = S.Struct({ id: S.String });

// The Refund object (docs.stripe.com/api/refunds/object): only its id is stored.
const StripeRefund = S.Struct({ id: S.String });

// The Price objects of a list call for API version 2026-10-28.endive (docs.stripe.com/api/prices/object).
// `unit_amount` is null for a tiered price, which this app does not sell, so a null amount is refused
// rather than shown. `lookup_key` is null for a price nobody named.
const StripePriceList = S.Struct({
  data: S.Array(
    S.Struct({
      id: S.String,
      lookup_key: S.NullOr(S.String),
      unit_amount: S.NullOr(S.Finite),
      currency: S.String,
      recurring: S.NullOr(S.Struct({ interval: S.String })),
    }),
  ),
});

// How long the plan prices are reused before Stripe is asked again. A price change on Stripe
// appears on the pricing page within this window.
const priceCacheTtlMillis = 60 * 60 * 1000;

// A plan price as Checkout needs it: the Stripe price id beside what the pricing page shows.
type ResolvedPrice = PlanPrice & { readonly priceId: string };

// The fields the webhook stores, checked against the Subscription object for API version
// 2026-10-28.endive (docs.stripe.com/api/subscriptions/object): `customer` is a string (not
// expanded), `status` and `cancel_at_period_end` are top-level, and `metadata` is a map. The
// Subscription object no longer has current_period_end. Its period end is on each entry of
// `items.data`, which also carries `price.id` (docs.stripe.com/api/subscription_items/object).
// `payer_id` is copied from the Checkout Session's subscription_data.metadata. A subscription
// without it was not created by this app, so the webhook records the event and writes nothing.
// `price.metadata.plan` names the plan (set by scripts/stripe-sync-prices.ts), which the row stores.
export const StripeSubscription = S.Struct({
  id: S.String,
  customer: S.String,
  status: S.String,
  cancel_at_period_end: S.Boolean,
  metadata: S.Struct({ payer_id: S.optionalKey(S.String.pipe(S.check(S.isUUID()))) }),
  items: S.Struct({
    data: S.NonEmptyArray(
      S.Struct({
        price: S.Struct({
          id: S.String,
          metadata: S.Struct({ plan: S.optionalKey(S.String) }),
        }),
        current_period_end: S.Finite,
      }),
    ),
  }),
});

/**
 * A Stripe call for a subscription failed for a reason other than the subscription being gone. It is
 * a defect, not a typed refusal: the boundary logs it with a trace id and answers 500, which is what
 * the webhook needs so Stripe retries the event.
 */
const subscriptionUnavailable = () =>
  Effect.die(new Error("Stripe subscription could not be retrieved"));

// Each call reads only the settings it uses: the portal needs no price.
const secretKey = Config.Redacted("STRIPE_SECRET_KEY").pipe(Effect.mapError(notConfigured));
const rootUrl = Config.NonEmptyString("VITE_ROOT_URL").pipe(Effect.mapError(notConfigured));

// How long one Stripe price read may take. Without a limit, a slow Stripe holds the pricing page open.
const priceRequestTimeout = Duration.seconds(10);

/**
 * The lookup key of a sold price. A price the sync has not created is absent in Stripe, so the read
 * is refused with 503 until `bun run stripe:sync` runs; a 503 is not cached.
 */
const pricedAs = (listed: typeof StripePriceList.Type, plan: SubscriptionPlan) => {
  const lookupKey = planPrices[plan].lookupKey;
  const price = listed.data.find((candidate) => candidate.lookup_key === lookupKey);
  return price === undefined
    ? Option.none<(typeof StripePriceList.Type.data)[number]>()
    : Option.some(price);
};

/** The Checkout and Customer Portal calls. Each one is a Stripe REST call with form-encoded fields. */
export class Stripe extends Context.Service<Stripe>()("dfg-rocks/stripe", {
  make: Effect.gen(function* () {
    // `http` returns every status. `client` turns a non-2xx status into a failure.
    const http = yield* HttpClient.HttpClient;
    const client = http.pipe(HttpClient.filterStatusOk);

    // The sold prices, kept for `priceCacheTtlMillis`. A failed read is not kept, so the next
    // request asks Stripe again.
    const priceCache = yield* Ref.make(
      Option.none<{ readonly prices: ReadonlyArray<ResolvedPrice>; readonly expiresAt: number }>(),
    );

    // A form-encoded POST whose answer is decoded with `schema`. `headers` adds request headers,
    // such as an idempotency key. Any failure, a refusal included, is a 502: the caller cannot
    // tell what Stripe did.
    const postForm = Effect.fnUntraced(function* <A, I>(
      key: Redacted.Redacted,
      path: string,
      fields: ReadonlyArray<readonly [string, string]>,
      schema: S.Codec<A, I>,
      headers: Readonly<Record<string, string>> = {},
    ) {
      return yield* HttpClientRequest.post(`${stripeApi}${path}`).pipe(
        HttpClientRequest.bearerToken(key),
        HttpClientRequest.setHeader("Stripe-Version", stripeApiVersion),
        HttpClientRequest.setHeaders(headers),
        HttpClientRequest.bodyUrlParams(fields),
        client.execute,
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
        Effect.catch((error) =>
          Effect.logWarning("Stripe request failed", { path, error: error.message }).pipe(
            Effect.andThen(Effect.fail(new BadGateway({ message: "Stripe did not answer" }))),
          ),
        ),
      );
    });

    const postForHostedPage = Effect.fnUntraced(function* (
      key: Redacted.Redacted,
      path: string,
      fields: ReadonlyArray<readonly [string, string]>,
    ) {
      const page = yield* postForm(key, path, fields, HostedPage);
      return page.url;
    });

    // One list call for every sold plan: the active prices whose lookup keys are the plan names.
    const fetchPrices = Effect.fnUntraced(function* (key: Redacted.Redacted) {
      const query = new URLSearchParams({ active: "true" });
      for (const plan of SubscriptionPlan.literals) {
        query.append("lookup_keys[]", planPrices[plan].lookupKey);
      }
      const listed = yield* HttpClientRequest.get(`${stripeApi}/prices?${query}`).pipe(
        HttpClientRequest.bearerToken(key),
        HttpClientRequest.setHeader("Stripe-Version", stripeApiVersion),
        client.execute,
        Effect.flatMap(HttpClientResponse.schemaBodyJson(StripePriceList)),
        Effect.timeout(priceRequestTimeout),
        Effect.catch((error) =>
          Effect.logWarning("Stripe price request failed", {
            error: error._tag,
            message: error.message,
            cause: Cause.pretty(Cause.fail(error)),
          }).pipe(
            Effect.andThen(Effect.fail(new BadGateway({ message: "Stripe did not answer" }))),
          ),
        ),
      );
      const resolve = Effect.fnUntraced(function* (plan: SubscriptionPlan) {
        const price = yield* Option.match(pricedAs(listed, plan), {
          onNone: () =>
            Effect.logWarning("Stripe has no active price for a plan; run the price sync", {
              plan,
            }).pipe(
              Effect.andThen(
                Effect.fail(
                  new ServiceUnavailable({
                    message: "Subscription prices are not set up",
                    reason: "misconfigured",
                  }),
                ),
              ),
            ),
          onSome: Effect.succeed,
        });
        // The price must bill as the plan declares: a recurring price for the monthly plan, a
        // one-time price (recurring null) for the lifetime pass. Anything else is a price the
        // sync has made wrongly, which this app refuses to sell.
        const interval = price.recurring === null ? null : price.recurring.interval;
        if (price.unit_amount === null || interval !== planPrices[plan].interval) {
          yield* Effect.logWarning("Stripe price does not bill as the plan declares", { plan });
          return yield* new BadGateway({ message: "Stripe price is not usable" });
        }
        return {
          plan,
          priceId: price.id,
          amount: price.unit_amount,
          currency: price.currency,
          interval,
        } satisfies ResolvedPrice;
      });
      return yield* Effect.forEach(SubscriptionPlan.literals, resolve);
    });

    /**
     * The Stripe customer behind the user's own subscriptions, the newest first. Runs in the caller's
     * visitor transaction, so RLS shows the caller only its own rows.
     */
    const customerOf = Effect.fn("customerOf")(function* (userId: string) {
      const row = yield* visitor.maybe(CustomerRow, (k) =>
        k
          .selectFrom("app_public.subscriptions")
          .select(["stripe_customer_id"])
          .where("payer_id", "=", userId)
          .orderBy("created_at", "desc")
          .limit(1),
      );
      return Option.map(row, (customer) => customer.stripe_customer_id);
    });

    const CustomerRow = S.Struct({
      stripe_customer_id: S.String,
    });

    /**
     * The reader's unrevoked lifetime pass, or none. Runs in the caller's visitor transaction, so
     * row security shows the caller only its own pass.
     */
    const lifetimePassOf = Effect.fn("lifetimePassOf")(function* (userId: string) {
      const row = yield* visitor.maybe(LifetimePassRow, (k) =>
        k
          .selectFrom("app_public.lifetime_passes")
          .select(["purchased_at"])
          .where("user_id", "=", userId)
          .where("revoked_at", "is", null)
          .orderBy("purchased_at", "desc")
          .limit(1),
      );
      return Option.map(
        row,
        (pass): LifetimePassView => ({ purchased_at: pass.purchased_at }),
      );
    });

    const LifetimePassRow = S.Struct({ purchased_at: S.Date });

    // The reader's payer relation and checkout eligibility, one row from SQL
    // (app_public.payer_relation and checkout_eligibility). A missing row or a value the schema does
    // not name is a broken invariant, so the request dies instead of answering a guess.
    const relationAndEligibility = Effect.fn("relationAndEligibility")(function* () {
      const row = yield* visitor.one(RelationRow, (k) =>
        k.selectNoFrom(() => [
          sql<string>`app_public.payer_relation()`.as("payer"),
          sql<string>`app_public.checkout_eligibility()`.as("checkout"),
        ]),
      );
      const payer = yield* S.decodeUnknownEffect(PayerRelation)(row.payer).pipe(Effect.orDie);
      const checkout = yield* S.decodeUnknownEffect(CheckoutEligibility)(row.checkout).pipe(
        Effect.orDie,
      );
      return { payer, checkout };
    }, Effect.orDie);

    const RelationRow = S.Struct({
      payer: S.String,
      checkout: S.String,
    });

    /**
     * The reader's own subscription, or the live subscription that covers the reader. A live row
     * sorts first, so a reader whose newest row is canceled still sees a live one. The live flag is
     * computed in SQL. Runs in the caller's visitor transaction.
     */
    const subscriptionView = Effect.fn("subscriptionView")(function* (
      userId: string,
      which: "own" | "covering",
    ) {
      const live = sql<boolean>`app_public.subscription_is_live(status, current_period_end)`;
      const row = yield* visitor.maybe(SubscriptionViewRow, (k) => {
        const query = k
          .selectFrom("app_public.subscriptions")
          .select(["status", "plan", "current_period_end", "cancel_at_period_end", live.as("live")])
          .where("payer_id", which === "own" ? "=" : "<>", userId)
          .orderBy(live, "desc")
          .orderBy("created_at", "desc")
          .limit(1);
        return which === "covering" ? query.where(live) : query;
      });
      return Option.match(row, {
        onNone: () => Option.none<SubscriptionView>(),
        onSome: (view) => {
          const plan = S.decodeUnknownOption(S.NullOr(SubscriptionPlan))(view.plan).pipe(
            Option.getOrNull,
          );
          return Option.some({
            status: view.status,
            plan,
            current_period_end: view.current_period_end,
            cancel_at_period_end: view.cancel_at_period_end,
            live: view.live,
          } satisfies SubscriptionView);
        },
      });
    });

    const SubscriptionViewRow = S.Struct({
      status: S.String,
      plan: S.NullOr(S.String),
      current_period_end: S.Date,
      cancel_at_period_end: S.Boolean,
      live: S.Boolean,
    });

    // The sold prices, from the cache while it is fresh. Refused with 503 while a sold plan has no
    // Stripe price, and with 502 when Stripe cannot answer.
    const resolvedPrices = Effect.fn("resolvedPrices")(function* () {
      const now = yield* Clock.currentTimeMillis;
      const cached = yield* Ref.get(priceCache);
      if (Option.isSome(cached) && cached.value.expiresAt > now) {
        return cached.value.prices;
      }
      const key = yield* secretKey;
      const prices = yield* fetchPrices(key);
      yield* Ref.set(priceCache, Option.some({ prices, expiresAt: now + priceCacheTtlMillis }));
      return prices;
    });

    return {
      /** The sold plans' prices, as Stripe states them, for the pricing page. */
      planPrices: Effect.fn("planPrices")(function* () {
        const prices = yield* resolvedPrices();
        return prices.map(({ plan, amount, currency, interval }): PlanPrice => ({
          plan,
          amount,
          currency,
          interval,
        }));
      }),

      /**
       * Who pays for the reader, what the reader may do about it, and the subscriptions that matter
       * to the reader: `own` (the reader's own, which the reader manages) and `covering` (a live
       * subscription of a family's billing contact). Every fact comes from SQL functions read under
       * the caller's row security, so the rules live in the database. Runs in the visitor transaction.
       */
      billingStatus: Effect.fn("billingStatus")(function* (userId: string) {
        const { payer, checkout } = yield* relationAndEligibility();
        const own = yield* subscriptionView(userId, "own");
        const covering = yield* subscriptionView(userId, "covering");
        const pass = yield* lifetimePassOf(userId);
        return {
          payer,
          checkout,
          own: Option.getOrNull(own),
          covering: Option.getOrNull(covering),
          pass: Option.getOrNull(pass),
        } satisfies MySubscriptionResponse;
      }),

      /**
       * The Stripe customer the caller subscribes through, or none before its first subscription.
       * Refused with 409 when a live subscription already covers the caller, and with 403 when the
       * caller pays through a family's billing contact. The lifetime pass skips these rules, so
       * `plan` decides whether they apply. Runs in the caller's visitor transaction.
       */
      checkoutCustomer: Effect.fn("checkoutCustomer")(function* (
        userId: string,
        plan: SubscriptionPlan,
      ) {
        if (plan === "lifetime") {
          // Anyone signed in without a live pass may buy one, so the subscription's eligibility
          // rules do not apply: a family member and a reader a subscription already covers may
          // still own their content for good. The pass check itself is `lifetimeCheckoutCustomer`.
          return yield* customerOf(userId);
        }
        const { checkout } = yield* relationAndEligibility();
        yield* Match.value(checkout).pipe(
          Match.when("allowed", () => Effect.void),
          Match.when("covered", () =>
            Effect.fail(
              new Conflict({
                message: "A subscription already covers you",
                reason: "already_exists",
              }),
            ),
          ),
          Match.when("not_billing_contact", () =>
            Effect.fail(
              new Forbidden({
                message: "Your family's billing contact subscribes for you",
                reason: "access_denied",
              }),
            ),
          ),
          Match.when("no_billing_contact", () =>
            Effect.fail(
              new Forbidden({
                message: "Your family has no billing contact yet, so it cannot subscribe",
                reason: "access_denied",
              }),
            ),
          ),
          Match.exhaustive,
        );
        return yield* customerOf(userId);
      }),

      /**
       * The Stripe customer the caller buys a lifetime pass through. Refused with 409 when the
       * caller already holds an unrevoked pass; otherwise anyone signed in may buy one, so the
       * subscription's eligibility rules do not apply. Runs in the caller's visitor transaction.
       */
      lifetimeCheckoutCustomer: Effect.fn("lifetimeCheckoutCustomer")(function* (
        userId: string,
      ) {
        const pass = yield* lifetimePassOf(userId);
        if (Option.isSome(pass)) {
          return yield* new Conflict({
            message: "You already have lifetime access",
            reason: "already_exists",
          });
        }
        return yield* customerOf(userId);
      }),

      /**
       * A Checkout Session that starts the caller's purchase, and the page to send the browser to:
       * a subscription for the monthly plan, a one-time payment for the lifetime pass. Call it
       * outside the visitor transaction: it makes an HTTP request.
       */
      createCheckoutSession: Effect.fn("createCheckoutSession")(function* (
        userId: string,
        plan: SubscriptionPlan,
        customer: Option.Option<string>,
      ) {
        const key = yield* secretKey;
        // resolvedPrices holds every sold plan, so a plan without a price is a broken invariant.
        const price = yield* Effect.fromOption(
          Option.fromNullishOr(
            (yield* resolvedPrices()).find((candidate) => candidate.plan === plan),
          ),
        ).pipe(
          Effect.map((candidate) => candidate.priceId),
          Effect.orDie,
        );
        const root = yield* rootUrl;
        // customer_update is valid only with a customer. Without one, Stripe creates the customer
        // and asks for the email and address during Checkout.
        const customerFields = Option.match(customer, {
          onNone: (): ReadonlyArray<readonly [string, string]> => [],
          onSome: (id): ReadonlyArray<readonly [string, string]> => [
            ["customer", id],
            ["customer_update[address]", "auto"],
          ],
        });
        // The payer travels with the purchase, so the webhook learns who bought it. A subscription
        // copies its metadata onto every customer.subscription.* event, whatever order they arrive
        // in; a one-time payment names its buyer in the session's own metadata, which the
        // checkout.session.completed event repeats.
        const payerFields: ReadonlyArray<readonly [string, string]> =
          plan === "lifetime"
            ? [["metadata[buyer_id]", userId]]
            : [["subscription_data[metadata][payer_id]", userId]];
        return yield* postForHostedPage(key, "/checkout/sessions", [
          ["mode", plan === "lifetime" ? "payment" : "subscription"],
          ["line_items[0][price]", price],
          ["line_items[0][quantity]", "1"],
          ["automatic_tax[enabled]", "true"],
          ["allow_promotion_codes", "true"],
          ["client_reference_id", userId],
          ...payerFields,
          ["success_url", `${root}/subscribe/success`],
          ["cancel_url", `${root}/pricing`],
          ...customerFields,
        ]);
      }),

      /**
       * A Checkout Session that collects a booking's deposit: its id, and the page to send the
       * browser to.
       * The session carries the hold's id, which the webhook uses to confirm or release the hold,
       * and expires with the hold. Only methods that settle at once are offered (card, Cash App
       * Pay), so a payment is known before the hold ends. Call it outside the visitor transaction.
       */
      createDepositCheckout: Effect.fn("createDepositCheckout")(function* (values: {
        holdId: string;
        payerId: string;
        amountCents: number;
        expiresAt: Date;
      }) {
        const key = yield* secretKey;
        const root = yield* rootUrl;
        return yield* postForm(
          key,
          "/checkout/sessions",
          [
            ["mode", "payment"],
            ["line_items[0][price_data][currency]", "usd"],
            ["line_items[0][price_data][unit_amount]", String(values.amountCents)],
            ["line_items[0][price_data][product_data][name]", "Lesson deposit"],
            ["line_items[0][quantity]", "1"],
            ["payment_method_types[0]", "card"],
            ["payment_method_types[1]", "cashapp"],
            ["client_reference_id", values.payerId],
            ["metadata[booking_hold_id]", values.holdId],
            ["payment_intent_data[metadata][booking_hold_id]", values.holdId],
            ["expires_at", String(Math.floor(values.expiresAt.getTime() / 1000))],
            ["success_url", `${root}/my-lessons?booked=1`],
            ["cancel_url", `${root}/book-lesson`],
          ],
          CheckoutSession,
        );
      }),

      /**
       * A Checkout Session that collects a payment toward one bill: its id, and the page to send the
       * browser to. The session carries the bill's id, which the webhook uses to record the payment.
       * Card, Cash App Pay and US bank account are offered; a bank payment settles days later, and
       * the webhook hears of it then. Call it outside the visitor transaction.
       */
      createBillCheckout: Effect.fn("createBillCheckout")(function* (values: {
        billId: string;
        billNumber: number;
        payerId: string;
        amountCents: number;
      }) {
        const key = yield* secretKey;
        const root = yield* rootUrl;
        return yield* postForm(
          key,
          "/checkout/sessions",
          [
            ["mode", "payment"],
            ["line_items[0][price_data][currency]", "usd"],
            ["line_items[0][price_data][unit_amount]", String(values.amountCents)],
            ["line_items[0][price_data][product_data][name]", `Bill #${values.billNumber}`],
            ["line_items[0][quantity]", "1"],
            ["payment_method_types[0]", "card"],
            ["payment_method_types[1]", "cashapp"],
            ["payment_method_types[2]", "us_bank_account"],
            ["client_reference_id", values.payerId],
            ["metadata[bill_id]", values.billId],
            ["payment_intent_data[metadata][bill_id]", values.billId],
            ["success_url", `${root}/bills/${values.billId}?paid=1`],
            ["cancel_url", `${root}/bills/${values.billId}`],
          ],
          CheckoutSession,
        );
      }),

      /**
       * Refunds a deposit to the card that paid it, and returns the Stripe refund's id. The
       * idempotency key is the deposit's id, so a retry after a lost answer asks for the same refund
       * and never a second one. Call it outside the visitor transaction.
       */
      refundDeposit: Effect.fn("refundDeposit")(function* (values: {
        depositId: string;
        paymentIntentId: string;
        amountCents: number;
      }) {
        const key = yield* secretKey;
        const refund = yield* postForm(
          key,
          "/refunds",
          [
            ["payment_intent", values.paymentIntentId],
            ["amount", String(values.amountCents)],
            ["metadata[lesson_deposit_id]", values.depositId],
          ],
          StripeRefund,
          { "Idempotency-Key": `lesson-deposit-refund-${values.depositId}` },
        );
        return refund.id;
      }),

      /**
       * The Stripe customer of the caller's own subscription. A student who joined a paying family
       * still manages a subscription they bought before, so the lookup is by the caller, not by
       * the payer. Refuses with 404 when the caller has none.
       */
      ownCustomer: Effect.fn("ownCustomer")(function* (userId: string) {
        const customer = yield* customerOf(userId);
        return yield* Effect.fromOption(customer).pipe(
          Effect.mapError(() => new NotFound({ message: "You have no subscription to manage" })),
        );
      }),

      /**
       * The subscription as Stripe holds it now: none when Stripe no longer has it (404). A webhook
       * event is a snapshot from when it was sent, so the webhook reads the latest copy. Any other
       * failure is an error, so the caller can refuse the delivery and let Stripe retry it.
       */
      retrieveSubscription: Effect.fn("retrieveSubscription")(function* (id: string) {
        const key = yield* secretKey;
        const response = yield* HttpClientRequest.get(
          `${stripeApi}/subscriptions/${encodeURIComponent(id)}`,
        ).pipe(
          HttpClientRequest.bearerToken(key),
          HttpClientRequest.setHeader("Stripe-Version", stripeApiVersion),
          http.execute,
          Effect.catch(() =>
            Effect.logWarning("Stripe subscription request failed", { subscription: id }).pipe(
              Effect.andThen(subscriptionUnavailable()),
            ),
          ),
        );
        if (response.status === 404) {
          return Option.none();
        }
        if (response.status < 200 || response.status >= 300) {
          yield* Effect.logWarning("Stripe refused the subscription request", {
            subscription: id,
            status: response.status,
          });
          return yield* subscriptionUnavailable();
        }
        const subscription = yield* HttpClientResponse.schemaBodyJson(StripeSubscription)(
          response,
        ).pipe(
          Effect.catch(() =>
            Effect.logWarning("Stripe subscription body did not match", {
              subscription: id,
            }).pipe(Effect.andThen(subscriptionUnavailable())),
          ),
        );
        return Option.some(subscription);
      }),

      /**
       * Asks Stripe to cancel a subscription at its period's end, so it stops renewing while the
       * buyer keeps what they paid for. The webhook calls it outside any database transaction: a
       * failed call fails the delivery, so Stripe retries the event and the call.
       */
      cancelSubscriptionAtPeriodEnd: Effect.fn("cancelSubscriptionAtPeriodEnd")(function* (
        id: string,
      ) {
        const key = yield* secretKey;
        return yield* postForm(
          key,
          `/subscriptions/${encodeURIComponent(id)}`,
          [["cancel_at_period_end", "true"]],
          CancelledSubscription,
        );
      }),

      /**
       * Expires an open Checkout Session, so it can no longer be paid. Fails when Stripe refuses,
       * as it does for a session already paid. Call it outside the visitor transaction.
       */
      expireCheckout: Effect.fn("expireCheckout")(function* (sessionId: string) {
        const key = yield* secretKey;
        yield* postForm(
          key,
          `/checkout/sessions/${encodeURIComponent(sessionId)}/expire`,
          [],
          ExpiredSession,
        );
      }),

      /** A Customer Portal session for a customer, and the page to send the browser to. */
      createPortalSession: Effect.fn("createPortalSession")(function* (customer: string) {
        const key = yield* secretKey;
        const root = yield* rootUrl;
        return yield* postForHostedPage(key, "/billing_portal/sessions", [
          ["customer", customer],
          ["return_url", `${root}/settings`],
        ]);
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);

  /**
   * The same service over another HTTP client. E2E runs pass a fake client, so no request leaves
   * the test server; the payer rules and the price settings still run against the database.
   */
  static readonly layerWithHttp = (client: Layer.Layer<HttpClient.HttpClient>) =>
    Layer.effect(this, this.make).pipe(Layer.provide(client));
}
