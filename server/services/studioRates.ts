import { Context, Effect, Layer, Option } from "effect";
import * as S from "effect/Schema";
import { runnerOn } from "@danielfgray/stompbox/db";
import type { DB } from "../../generated/db.js";
import { StudioRates as Rates } from "../../shared/api/studioRates.js";
import { OwnerPool } from "../pools.js";
import { BookingOptionRow, bookingOptionsQuery } from "./lessons.js";

/** The admin_settings key that holds the rates; app_public.booking_rates reads it. */
export const studioRatesKey = "default_rates";

/**
 * The studio's default price for each place, kept in admin settings. Staff save it, and the
 * database reads it to price a booking, so it runs as the owner role: the table is private.
 */
export class StudioRates extends Context.Service<StudioRates>()("dfg-rocks/studioRates", {
  make: Effect.gen(function* () {
    const pool = yield* OwnerPool;
    const owner = runnerOn<DB, never>(Effect.succeed(pool));

    return {
      get: Effect.fn("StudioRates.get")(function* () {
        const stored = yield* owner.maybe(S.Struct({ value: S.Unknown }), (k) =>
          k
            .selectFrom("app_private.admin_settings")
            .select("value")
            .where("key", "=", studioRatesKey),
        );
        // Decoded on every read, so a malformed stored value fails as a SchemaError.
        return yield* Option.match(stored, {
          onNone: () => Effect.succeed<Rates>([]),
          onSome: ({ value }) => S.decodeUnknownEffect(Rates)(value).pipe(Effect.orDie),
        });
      }),

      /** What a visitor who has not signed in is offered: the places with a default rate. */
      publicBookingOptions: Effect.fn("StudioRates.publicBookingOptions")(function* () {
        return yield* owner.all(BookingOptionRow, (k) => bookingOptionsQuery(k, null));
      }),

      save: Effect.fn("StudioRates.save")(function* (rates: Rates) {
        const value = JSON.stringify(rates);
        yield* owner.exec((k) =>
          k
            .insertInto("app_private.admin_settings")
            .values({ key: studioRatesKey, value })
            .onConflict((oc) => oc.column("key").doUpdateSet({ value })),
        );
        return rates;
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
