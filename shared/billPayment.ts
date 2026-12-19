/**
 * The amounts a payer can pay toward one bill online: from half the open balance to all of it.
 * Stripe cannot charge less than 50 cents in US dollars, so a balance under that cannot be paid
 * online, and half a small balance is raised to that floor.
 */
export const stripeMinimumChargeCents = 50;

export type PayableRange = { readonly minCents: number; readonly maxCents: number };

/** The range a payer may choose from, or null when the open balance cannot be charged online. */
export function payableRange(openCents: number): PayableRange | null {
  if (!Number.isInteger(openCents) || openCents < stripeMinimumChargeCents) return null;
  return {
    minCents: Math.max(Math.ceil(openCents / 2), stripeMinimumChargeCents),
    maxCents: openCents,
  };
}

/** Whether `amountCents` is a whole number of cents inside the range for `openCents`. */
export function isPayableAmount(openCents: number, amountCents: number): boolean {
  const range = payableRange(openCents);
  return (
    range !== null &&
    Number.isInteger(amountCents) &&
    amountCents >= range.minCents &&
    amountCents <= range.maxCents
  );
}
