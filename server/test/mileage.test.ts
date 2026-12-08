import { describe, expect, it } from "vitest";
import { effectiveMiles, mileageCents } from "../../shared/mileage.js";

const charge = (roundTripMiles: number, freeRadiusMiles = 10, ratePerMileCents = 70) =>
  mileageCents({ roundTripMiles, freeRadiusMiles, ratePerMileCents });

describe("mileageCents", () => {
  it("charges nothing inside the free radius, and at its edge", () => {
    expect(charge(4)).toBe(0);
    expect(charge(10)).toBe(0);
  });

  it("charges only the miles beyond the free radius", () => {
    expect(charge(30)).toBe(1400);
    expect(charge(10.1)).toBe(7);
  });

  it("rounds a half cent up", () => {
    // 0.5 mi over at 5 cents is 2.5 cents.
    expect(charge(10.5, 10, 5)).toBe(3);
    // 0.3 mi over at 5 cents is 1.5 cents.
    expect(charge(10.3, 10, 5)).toBe(2);
  });

  it("is exact where floating point is not", () => {
    // 0.3 - 0.1 is 0.19999999999999998 in floating point.
    expect(charge(0.3, 0.1, 100)).toBe(20);
  });

  it("charges nothing at a zero rate and everything past a zero radius", () => {
    expect(charge(50, 10, 0)).toBe(0);
    expect(charge(5, 0, 100)).toBe(500);
  });
});

describe("effectiveMiles", () => {
  it("prefers the staff override, even a zero", () => {
    expect(effectiveMiles({ roundTripMiles: 12, milesOverride: 0 })).toBe(0);
    expect(effectiveMiles({ roundTripMiles: 12, milesOverride: 8 })).toBe(8);
  });

  it("falls back to the computed miles, and is null when neither is known", () => {
    expect(effectiveMiles({ roundTripMiles: 12, milesOverride: null })).toBe(12);
    expect(effectiveMiles({ roundTripMiles: null, milesOverride: null })).toBeNull();
  });
});
