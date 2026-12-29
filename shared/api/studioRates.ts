import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { Admin, Csrf, Session } from "./guards.js";
import { Schema as S } from "effect";
import { LocationType } from "../schemas.js";

/** The studio's price for one place, for a person with no rate of their own. */
export const StudioRate = S.Struct({
  location_type: LocationType,
  rate_cents: S.Int.pipe(S.check(S.isGreaterThan(0))),
  /** The lesson length the price is for. */
  lesson_duration_minutes: S.Literals([30, 60]),
});
export type StudioRate = typeof StudioRate.Type;

/** At most one rate per place; a place with none is not offered to a person with no rate. */
export const StudioRates = S.Array(StudioRate).check(
  S.makeFilter((rates) =>
    new Set(rates.map((rate) => rate.location_type)).size === rates.length
      ? undefined
      : "Set at most one price for each place.",
  ),
);
export type StudioRates = typeof StudioRates.Type;

export const studioRatesAdminGroup = HttpApiGroup.make("studioRatesAdmin")
  .add(
    HttpApiEndpoint.get("studioRates", "/studio-rates", {
      success: StudioRates,
    }),
  )
  .add(
    HttpApiEndpoint.put("saveStudioRates", "/studio-rates", {
      payload: StudioRates,
      success: StudioRates,
    }),
  )
  .middleware(Csrf)
  .middleware(Admin)
  .middleware(Session)
  .prefix("/api/admin");
