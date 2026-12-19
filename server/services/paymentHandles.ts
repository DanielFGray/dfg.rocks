import { Context, Effect, Layer, Option } from "effect";
import * as S from "effect/Schema";
import { runnerOn } from "@danielfgray/stompbox/db";
import type { DB } from "../../generated/db.js";
import { PaymentHandles as Handles } from "../../shared/api/paymentHandles.js";
import { OwnerPool } from "../pools.js";

/** The admin_settings key that holds the handles as one object. */
const settingsKey = "payment_handles";

const noHandles: Handles = { venmo: "", zelle: "", paypal: "" };

/**
 * The studio's Venmo, Zelle and PayPal handles, kept in admin settings. A payer reads them on a
 * bill's page and staff save them, so both run as the owner role: the table is private.
 */
export class PaymentHandles extends Context.Service<PaymentHandles>()("dfg-rocks/paymentHandles", {
  make: Effect.gen(function* () {
    const pool = yield* OwnerPool;
    const owner = runnerOn<DB, never>(Effect.succeed(pool));

    return {
      get: Effect.fn("PaymentHandles.get")(function* () {
        const stored = yield* owner.maybe(S.Struct({ value: S.Unknown }), (k) =>
          k.selectFrom("app_private.admin_settings").select("value").where("key", "=", settingsKey),
        );
        // Decoded on every read, so a malformed stored value fails as a SchemaError.
        return yield* Option.match(stored, {
          onNone: () => Effect.succeed(noHandles),
          onSome: ({ value }) => S.decodeUnknownEffect(Handles)(value).pipe(Effect.orDie),
        });
      }),

      save: Effect.fn("PaymentHandles.save")(function* (handles: Handles) {
        const value = JSON.stringify(handles);
        yield* owner.exec((k) =>
          k
            .insertInto("app_private.admin_settings")
            .values({ key: settingsKey, value })
            .onConflict((oc) => oc.column("key").doUpdateSet({ value })),
        );
        return handles;
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
