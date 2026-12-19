import { describe, expect, it } from "vitest";
import { allocatePayment } from "../services/billingCalculation.js";
import type { BillForAllocation } from "../services/billingCalculation.js";

describe("allocatePayment", () => {
  function bill(overrides: Partial<BillForAllocation> & { id: string }): BillForAllocation {
    return {
      totalCents: 10000,
      adjustmentsCents: 0,
      creditsAppliedCents: 0,
      paidCents: 0,
      dueDate: null,
      status: "issued",
      ...overrides,
    };
  }

  it("allocates to a single bill", () => {
    const result = allocatePayment({
      paymentAmountCents: 5000,
      bills: [bill({ id: "b1", totalCents: 10000 })],
    });
    expect(result).toEqual([{ billId: "b1", amountCents: 5000 }]);
  });

  it("allocates oldest due date first", () => {
    const result = allocatePayment({
      paymentAmountCents: 8000,
      bills: [
        bill({ id: "b1", totalCents: 6000, dueDate: "2026-07-01" }),
        bill({ id: "b2", totalCents: 6000, dueDate: "2026-08-01" }),
      ],
    });
    expect(result).toEqual([
      { billId: "b1", amountCents: 6000 },
      { billId: "b2", amountCents: 2000 },
    ]);
  });

  it("sorts null due dates after known due dates", () => {
    const result = allocatePayment({
      paymentAmountCents: 15000,
      bills: [
        bill({ id: "b1", totalCents: 5000, dueDate: null }),
        bill({ id: "b2", totalCents: 5000, dueDate: "2026-06-01" }),
        bill({ id: "b3", totalCents: 5000, dueDate: "2026-07-01" }),
      ],
    });
    // b2 (June) first, then b3 (July), then b1 (no due date)
    expect(result).toEqual([
      { billId: "b2", amountCents: 5000 },
      { billId: "b3", amountCents: 5000 },
      { billId: "b1", amountCents: 5000 },
    ]);
  });

  it("handles partial payment across multiple bills", () => {
    const result = allocatePayment({
      paymentAmountCents: 3500,
      bills: [
        bill({ id: "b1", totalCents: 2000, dueDate: "2026-07-01" }),
        bill({ id: "b2", totalCents: 3000, dueDate: "2026-08-01" }),
      ],
    });
    expect(result).toEqual([
      { billId: "b1", amountCents: 2000 },
      { billId: "b2", amountCents: 1500 },
    ]);
  });

  it("respects outstanding from adjustments, credits, and prior payments", () => {
    const result = allocatePayment({
      paymentAmountCents: 5000,
      bills: [
        bill({
          id: "b1",
          totalCents: 10000,
          adjustmentsCents: -2000,
          creditsAppliedCents: 3000,
          paidCents: 1000,
          dueDate: "2026-07-01",
        }),
      ],
    });
    // outstanding = 10000 - 2000 - 3000 - 1000 = 4000
    expect(result).toEqual([{ billId: "b1", amountCents: 4000 }]);
  });

  it("skips fully paid bills", () => {
    const result = allocatePayment({
      paymentAmountCents: 5000,
      bills: [
        bill({ id: "b1", totalCents: 5000, paidCents: 5000, dueDate: "2026-06-01" }),
        bill({ id: "b2", totalCents: 5000, dueDate: "2026-07-01" }),
      ],
    });
    expect(result).toEqual([{ billId: "b2", amountCents: 5000 }]);
  });

  it("skips draft/cancelled/void bills", () => {
    const result = allocatePayment({
      paymentAmountCents: 5000,
      bills: [
        bill({ id: "b1", totalCents: 5000, status: "draft", dueDate: "2026-06-01" }),
        bill({ id: "b2", totalCents: 5000, status: "issued", dueDate: "2026-07-01" }),
      ],
    });
    expect(result).toEqual([{ billId: "b2", amountCents: 5000 }]);
  });

  describe("explicit allocations", () => {
    it("uses explicit allocations first, then oldest-first for remainder", () => {
      const result = allocatePayment({
        paymentAmountCents: 10000,
        explicitAllocations: [{ billId: "b2", amountCents: 3000 }],
        bills: [
          bill({ id: "b1", totalCents: 5000, dueDate: "2026-07-01" }),
          bill({ id: "b2", totalCents: 5000, dueDate: "2026-08-01" }),
        ],
      });
      expect(result).toEqual([
        { billId: "b2", amountCents: 5000 },
        { billId: "b1", amountCents: 5000 },
      ]);
    });

    it("rejects explicit allocations exceeding payment amount", () => {
      expect(() =>
        allocatePayment({
          paymentAmountCents: 1000,
          explicitAllocations: [{ billId: "b1", amountCents: 2000 }],
          bills: [bill({ id: "b1", totalCents: 5000 })],
        }),
      ).toThrow("Explicit allocations exceed payment amount");
    });

    it("rejects explicit allocation exceeding bill outstanding", () => {
      expect(() =>
        allocatePayment({
          paymentAmountCents: 5000,
          explicitAllocations: [{ billId: "b1", amountCents: 3000 }],
          bills: [bill({ id: "b1", totalCents: 2000 })],
        }),
      ).toThrow("exceeds outstanding balance");
    });
  });

  it("returns empty array for no open bills", () => {
    const result = allocatePayment({
      paymentAmountCents: 5000,
      bills: [bill({ id: "b1", status: "draft" })],
    });
    expect(result).toEqual([]);
  });

  it("rejects non-integer payment amount", () => {
    expect(() =>
      allocatePayment({
        paymentAmountCents: 10.5,
        bills: [],
      }),
    ).toThrow("integer number of cents");
  });
});
