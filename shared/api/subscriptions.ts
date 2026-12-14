import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { Csrf, Session } from "./guards.js";
import { Schema as S } from "effect";

/** The plans a payer can buy. Each is a price in shared/pricing.ts, found in Stripe by its lookup key. */
export const SubscriptionPlan = S.Literals(["monthly", "lifetime"]);
export type SubscriptionPlan = typeof SubscriptionPlan.Type;

/**
 * One plan's price as Stripe states it: `amount` in the currency's smallest unit, billed every
 * `interval`, which is null for the one-time lifetime pass.
 */
export const PlanPrice = S.Struct({
  plan: SubscriptionPlan,
  amount: S.Finite,
  currency: S.String,
  interval: S.NullOr(S.String),
});
export type PlanPrice = typeof PlanPrice.Type;

export const PlansResponse = S.Struct({ plans: S.Array(PlanPrice) });

/**
 * Who pays for the reader, from app_public.payer_relation: `self` (no family), `billing_contact`
 * (the reader pays for the family), `family_member` (the family's billing contact pays),
 * `no_billing_contact` (the family has none yet).
 */
export const PayerRelation = S.Literals([
  "self",
  "billing_contact",
  "family_member",
  "no_billing_contact",
]);
export type PayerRelation = typeof PayerRelation.Type;

/**
 * Whether the reader may start a subscription, from app_public.checkout_eligibility: `allowed`,
 * `covered` (a live subscription already reaches the reader), `not_billing_contact` (a family member
 * whose family's billing contact pays), `no_billing_contact` (the family has none yet).
 */
export const CheckoutEligibility = S.Literals([
  "allowed",
  "covered",
  "not_billing_contact",
  "no_billing_contact",
]);
export type CheckoutEligibility = typeof CheckoutEligibility.Type;

/**
 * A subscription as the reader may see it. `plan` is null when the price is not one of the two
 * plans. `live` is computed in the database: a paid status whose period has not ended.
 */
export const SubscriptionView = S.Struct({
  status: S.String,
  plan: S.NullOr(SubscriptionPlan),
  current_period_end: S.DateFromString,
  cancel_at_period_end: S.Boolean,
  live: S.Boolean,
});
export type SubscriptionView = typeof SubscriptionView.Type;

/**
 * The reader's lifetime pass: when the reader bought it. Null when the reader holds no unrevoked
 * one — a pass whose payment Stripe has refunded in full is no pass at all.
 */
export const LifetimePassView = S.Struct({
  purchased_at: S.DateFromString,
});
export type LifetimePassView = typeof LifetimePassView.Type;

/**
 * The reader's billing position. `own` is the reader's own subscription, which the reader manages in
 * the Customer Portal. `covering` is a live subscription that a family's billing contact holds for the
 * reader, which the contact manages. Either is null when there is none. `pass` is the reader's
 * lifetime pass, which no one manages: it opens the content for good.
 */
export const MySubscriptionResponse = S.Struct({
  payer: PayerRelation,
  checkout: CheckoutEligibility,
  own: S.NullOr(SubscriptionView),
  covering: S.NullOr(SubscriptionView),
  pass: S.NullOr(LifetimePassView),
});
export type MySubscriptionResponse = typeof MySubscriptionResponse.Type;

const CheckoutPayload = S.Struct({ plan: SubscriptionPlan });

/** A Stripe-hosted page the browser is sent to. */
const HostedPageResponse = S.Struct({ url: S.String });

export const subscriptionsGroup = HttpApiGroup.make("subscriptions")
  .add(
    HttpApiEndpoint.get("mySubscription", "/subscriptions/me", {
      success: MySubscriptionResponse,
    }),
  )
  .add(
    HttpApiEndpoint.post("startCheckout", "/subscriptions/checkout", {
      payload: CheckoutPayload,
      success: HostedPageResponse,
    }).middleware(Csrf),
  )
  .add(
    HttpApiEndpoint.post("openPortal", "/subscriptions/portal", {
      success: HostedPageResponse,
    }).middleware(Csrf),
  )
  .middleware(Session)
  .prefix("/api");
