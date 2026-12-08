import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { Admin, Csrf, Session, Staff } from "./guards.js";
import { Schema as S } from "effect";
import { params } from "./fields.js";

/** The longest address the form accepts. The table enforces the same limit. */
export const maxAddressLength = 300;

const Address = S.String.pipe(
  S.check(S.isTrimmed()),
  S.check(S.isBetweenLength(1, maxAddressLength)),
);

/**
 * pending: the miles job has not finished; ready: it stored the miles; failed: OpenRouteService
 * could not find the address.
 */
export const MilesStatus = S.Literals(["pending", "ready", "failed"]);
export type MilesStatus = typeof MilesStatus.Type;

/**
 * A student's home address. `miles` is what a booking uses: staff's override when set, else the
 * computed round trip; null while neither is known.
 */
export const HomeAddress = S.Struct({
  student_id: S.String,
  address: S.String,
  miles_status: MilesStatus,
  round_trip_miles: S.NullOr(S.Finite),
  miles_override: S.NullOr(S.Finite),
  miles: S.NullOr(S.Finite),
});
export type HomeAddress = typeof HomeAddress.Type;

export const SaveHomeAddressPayload = S.Struct({ address: Address });

/** Staff's correction in miles. Null removes it, so the computed miles apply again. */
export const SetMilesPayload = S.Struct({
  miles: S.NullOr(S.Finite.pipe(S.check(S.isGreaterThanOrEqualTo(0)))),
});

/**
 * The admin settings behind mileage. An empty home base address means mileage is not set up:
 * addresses stay pending and no bill carries mileage.
 */
export const MileageSettings = S.Struct({
  home_base_address: S.String.pipe(S.check(S.isMaxLength(maxAddressLength))),
  free_radius_miles: S.Finite.pipe(S.check(S.isGreaterThanOrEqualTo(0))),
  rate_per_mile_cents: S.Finite.pipe(S.check(S.isInt()), S.check(S.isGreaterThanOrEqualTo(0))),
});
export type MileageSettings = typeof MileageSettings.Type;

/** A student's address, for the student, a parent in the student's family, and staff. */
export const homeAddressesGroup = HttpApiGroup.make("homeAddresses")
  .add(
    HttpApiEndpoint.get("homeAddress", "/home-addresses/:studentId", {
      params: params("studentId"),
      success: S.NullOr(HomeAddress),
    }),
  )
  .add(
    HttpApiEndpoint.put("saveHomeAddress", "/home-addresses/:studentId", {
      params: params("studentId"),
      payload: SaveHomeAddressPayload,
      success: HomeAddress,
    }),
  )
  .middleware(Csrf)
  .middleware(Session)
  .prefix("/api");

export const homeAddressesStaffGroup = HttpApiGroup.make("homeAddressesStaff")
  .add(
    HttpApiEndpoint.put("setHomeAddressMiles", "/home-addresses/:studentId/miles", {
      params: params("studentId"),
      payload: SetMilesPayload,
      success: HomeAddress,
    }),
  )
  .middleware(Csrf)
  .middleware(Staff)
  .middleware(Session)
  .prefix("/api/admin");

export const mileageSettingsAdminGroup = HttpApiGroup.make("mileageSettingsAdmin")
  .add(
    HttpApiEndpoint.get("mileageSettings", "/mileage-settings", {
      success: MileageSettings,
    }),
  )
  .add(
    HttpApiEndpoint.put("saveMileageSettings", "/mileage-settings", {
      payload: MileageSettings,
      success: MileageSettings,
    }),
  )
  .middleware(Csrf)
  .middleware(Admin)
  .middleware(Session)
  .prefix("/api/admin");
