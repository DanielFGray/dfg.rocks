import { Effect, Layer } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { planPrices } from "../../shared/pricing.js";

/**
 * Stands in for Stripe in E2E runs, which start with NODE_ENV=test. It answers the calls the app
 * makes with the shapes Stripe returns, and sends no request off the test server. Checkout answers
 * with the success URL it was given, as if paid at once; expiring a session always succeeds; the
 * portal answers with its return URL marked `portal=opened`. A browser test can so see which page
 * the app asked for and that the app followed it. Each Checkout Session keeps its metadata, which
 * the testing API repeats in the session's paid event, as Stripe does. A refund answers with an id made from its payment
 * intent, so a test can tell that the app asked Stripe for it.
 */

// The sold plans' prices, from shared/pricing.ts, under the ids the testing API's subscriptions use.
const prices = Object.values(planPrices).map((price) => ({
  id: `price_e2e_${price.plan}`,
  plan: price.plan,
  lookupKey: price.lookupKey,
  interval: price.interval,
  unitAmount: price.amountCents,
  currency: price.currency,
}));

// The metadata of each Checkout Session the fake opened, by session id. Stripe keeps a session's
// metadata and repeats it in the session's events.
const checkoutSessions = new Map<string, Record<string, string>>();

/** The newest Checkout Session the fake opened with `metadata[key] = value`, if any. */
export const checkoutSessionWith = (key: string, value: string): string | undefined =>
  [...checkoutSessions].reverse().find(([, metadata]) => metadata[key] === value)?.[0];

/** The metadata a Checkout Session opened through the fake carries in its events. */
export const checkoutSessionMetadata = (sessionId: string): Record<string, string> =>
  checkoutSessions.get(sessionId) ?? {};

const formFields = (request: HttpClientRequest.HttpClientRequest) =>
  request.body._tag === "Uint8Array"
    ? new URLSearchParams(new TextDecoder().decode(request.body.body))
    : new URLSearchParams();

export const stripeFakeHttp = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request, url) => {
    const json = (status: number, body: unknown) =>
      HttpClientResponse.fromWeb(request, Response.json(body, { status }));

    if (request.method === "POST" && url.pathname === "/v1/checkout/sessions") {
      const fields = formFields(request);
      const successUrl = fields.get("success_url");
      if (successUrl === null) {
        return Effect.succeed(json(400, { error: { message: "success_url is required" } }));
      }
      const id = `cs_e2e_${crypto.randomUUID()}`;
      const metadata: Record<string, string> = {};
      for (const [name, value] of fields) {
        const key = /^metadata\[(.+)\]$/.exec(name)?.[1];
        if (key !== undefined) metadata[key] = value;
      }
      checkoutSessions.set(id, metadata);
      return Effect.succeed(json(200, { id, url: successUrl }));
    }
    const expire = /^\/v1\/checkout\/sessions\/([^/]+)\/expire$/.exec(url.pathname);
    if (request.method === "POST" && expire !== null) {
      return Effect.succeed(json(200, { id: expire[1], status: "expired" }));
    }
    // Ending a subscription at its period end, as a lifetime pass's webhook asks.
    const subscription = /^\/v1\/subscriptions\/([^/]+)$/.exec(url.pathname);
    if (request.method === "POST" && subscription !== null) {
      return Effect.succeed(json(200, { id: subscription[1], cancel_at_period_end: true }));
    }
    if (request.method === "POST" && url.pathname === "/v1/billing_portal/sessions") {
      const returnUrl = formFields(request).get("return_url");
      if (returnUrl === null) {
        return Effect.succeed(json(400, { error: { message: "return_url is required" } }));
      }
      const opened = new URL(returnUrl);
      opened.searchParams.set("portal", "opened");
      return Effect.succeed(json(200, { url: opened.toString() }));
    }
    if (request.method === "POST" && url.pathname === "/v1/refunds") {
      const paymentIntent = formFields(request).get("payment_intent");
      return Effect.succeed(
        paymentIntent === null
          ? json(400, { error: { message: "payment_intent is required" } })
          : json(200, { id: `re_fake_${paymentIntent}`, status: "succeeded" }),
      );
    }
    if (request.method === "GET" && url.pathname === "/v1/prices") {
      const lookupKeys = url.searchParams.getAll("lookup_keys[]");
      const data = prices
        .filter((price) => lookupKeys.includes(price.lookupKey))
        .map((price) => ({
          id: price.id,
          object: "price",
          active: true,
          lookup_key: price.lookupKey,
          metadata: { plan: price.plan },
          currency: price.currency,
          unit_amount: price.unitAmount,
          recurring:
            price.interval === null ? null : { interval: price.interval, interval_count: 1 },
        }));
      return Effect.succeed(json(200, { object: "list", data, has_more: false }));
    }
    return Effect.succeed(
      json(404, { error: { message: `Not faked: ${request.method} ${url.pathname}` } }),
    );
  }),
);
