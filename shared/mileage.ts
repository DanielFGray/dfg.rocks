/**
 * Mileage for a home visit: max(0, round-trip miles - free radius miles) x rate per mile, in cents.
 *
 * Miles are kept to a tenth of a mile. The helper converts them to whole tenths first, so the
 * only rounding in the charge is the last step: the cents round half up (a half cent goes up).
 */

const TENTHS_PER_MILE = 10;

/** Miles as whole tenths of a mile, rounded to the nearest tenth. */
export const milesToTenths = (miles: number): number => Math.round(miles * TENTHS_PER_MILE);

/** The miles a booking uses: staff's override when set, else the miles the job computed. */
export const effectiveMiles = (stored: {
  readonly roundTripMiles: number | null;
  readonly milesOverride: number | null;
}): number | null => stored.milesOverride ?? stored.roundTripMiles;

export const mileageCents = (input: {
  readonly roundTripMiles: number;
  readonly freeRadiusMiles: number;
  readonly ratePerMileCents: number;
}): number => {
  const chargeableTenths = Math.max(
    0,
    milesToTenths(input.roundTripMiles) - milesToTenths(input.freeRadiusMiles),
  );
  // tenths x cents per mile / 10, in integers: add 5 to round the division half up.
  return Math.floor(
    (chargeableTenths * input.ratePerMileCents + TENTHS_PER_MILE / 2) / TENTHS_PER_MILE,
  );
};
