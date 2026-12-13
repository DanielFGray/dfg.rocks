import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { Admin, Csrf, Session } from "./guards.js";
import { Schema as S } from "effect";

const Handle = S.String.pipe(S.check(S.isTrimmed()), S.check(S.isMaxLength(100)));

/**
 * Where a payer can send money by hand: the studio's Venmo, Zelle and PayPal handles. An empty
 * handle is one the studio does not use, and the bill page leaves it out.
 */
export const PaymentHandles = S.Struct({ venmo: Handle, zelle: Handle, paypal: Handle });
export type PaymentHandles = typeof PaymentHandles.Type;

export const paymentHandlesAdminGroup = HttpApiGroup.make("paymentHandlesAdmin")
  .add(HttpApiEndpoint.get("paymentHandles", "/payment-handles", { success: PaymentHandles }))
  .add(
    HttpApiEndpoint.put("savePaymentHandles", "/payment-handles", {
      payload: PaymentHandles,
      success: PaymentHandles,
    }),
  )
  .middleware(Csrf)
  .middleware(Admin)
  .middleware(Session)
  .prefix("/api/admin");
