import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { Effect } from "effect";
import { Contract } from "../../shared/httpApi.js";
import { PaymentHandles } from "../services/paymentHandles.js";

export const PaymentHandlesAdminApiGroupLive = HttpApiBuilder.group(
  Contract,
  "paymentHandlesAdmin",
  (handlers) =>
    handlers
      .handle(
        "paymentHandles",
        Effect.fnUntraced(function* () {
          return yield* PaymentHandles.use((handles) => handles.get());
        }),
      )
      .handle(
        "savePaymentHandles",
        Effect.fnUntraced(function* ({ payload }) {
          return yield* PaymentHandles.use((handles) => handles.save(payload));
        }),
      ),
);
