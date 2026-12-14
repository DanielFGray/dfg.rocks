import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { Effect } from "effect";
import { withAuthContext } from "../visitor.js";
import { Contract } from "../../shared/httpApi.js";
import { CurrentSession } from "../../shared/api/guards.js";
import { checkRateLimit } from "../rateLimit.js";
import { Stripe } from "../services/stripe.js";

export const SubscriptionsApiGroupLive = HttpApiBuilder.group(
  Contract,
  "subscriptions",
  (handlers) =>
    handlers
      .handle(
        "mySubscription",
        Effect.fnUntraced(function* () {
          const auth = yield* CurrentSession;
          return yield* Stripe.use((stripe) =>
            stripe.billingStatus(auth.user.id).pipe(withAuthContext(auth.session.id)),
          );
        }),
      )
      .handle(
        "startCheckout",
        Effect.fnUntraced(function* ({ request, payload }) {
          yield* checkRateLimit("checkout", request.headers);
          const auth = yield* CurrentSession;
          // The visitor transaction closes before the Stripe call: no HTTP call runs inside one.
          // A lifetime pass skips the subscription's eligibility rules; its own rule is a 409 for
          // a buyer who already holds one.
          const customer = yield* Stripe.use((stripe) =>
            (payload.plan === "lifetime"
              ? stripe.lifetimeCheckoutCustomer(auth.user.id)
              : stripe.checkoutCustomer(auth.user.id, payload.plan)
            ).pipe(withAuthContext(auth.session.id)),
          );
          const url = yield* Stripe.use((stripe) =>
            stripe.createCheckoutSession(auth.user.id, payload.plan, customer),
          );
          return { url };
        }),
      )
      .handle(
        "openPortal",
        Effect.fnUntraced(function* ({ request }) {
          yield* checkRateLimit("billing-portal", request.headers);
          const auth = yield* CurrentSession;
          const customer = yield* Stripe.use((stripe) =>
            stripe.ownCustomer(auth.user.id).pipe(withAuthContext(auth.session.id)),
          );
          const url = yield* Stripe.use((stripe) => stripe.createPortalSession(customer));
          return { url };
        }),
      ),
);
