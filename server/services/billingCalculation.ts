export interface BillForAllocation {
  id: string;
  totalCents: number;
  adjustmentsCents: number;
  creditsAppliedCents: number;
  paidCents: number;
  dueDate: string | null;
  status: string;
}

export interface PaymentAllocation {
  billId: string;
  amountCents: number;
}

// -- Oldest-first payment allocation --

function outstandingCents(bill: BillForAllocation): number {
  return Math.max(
    0,
    bill.totalCents + bill.adjustmentsCents - bill.creditsAppliedCents - bill.paidCents,
  );
}

export function allocatePayment(input: {
  paymentAmountCents: number;
  bills: BillForAllocation[];
  explicitAllocations?: PaymentAllocation[];
}): PaymentAllocation[] {
  const { paymentAmountCents, bills, explicitAllocations } = input;
  assertPositiveCents(paymentAmountCents, "paymentAmountCents");

  const openBills = bills
    .filter((b) => b.status === "issued" || b.status === "paid")
    .filter((b) => outstandingCents(b) > 0);

  if (explicitAllocations && explicitAllocations.length > 0) {
    for (const allocation of explicitAllocations) {
      assertPositiveCents(allocation.amountCents, "allocation.amountCents");
    }
    const explicitTotal = explicitAllocations.reduce((s, a) => s + a.amountCents, 0);
    if (explicitTotal > paymentAmountCents) {
      throw new Error("Explicit allocations exceed payment amount");
    }

    for (const alloc of explicitAllocations) {
      const bill = openBills.find((b) => b.id === alloc.billId);
      if (!bill) {
        throw new Error(`Bill not found among open bills: ${alloc.billId}`);
      }
      if (alloc.amountCents > outstandingCents(bill)) {
        throw new Error(`Allocation exceeds outstanding balance for bill ${alloc.billId}`);
      }
    }

    const allocations = new Map<string, number>();
    for (const allocation of explicitAllocations) {
      allocations.set(
        allocation.billId,
        (allocations.get(allocation.billId) ?? 0) + allocation.amountCents,
      );
    }
    const remaining = paymentAmountCents - explicitTotal;
    if (remaining > 0) {
      const adjustedBills = openBills.map((bill) => ({
        ...bill,
        paidCents: bill.paidCents + (allocations.get(bill.id) ?? 0),
      }));
      for (const allocation of oldestFirst(remaining, adjustedBills)) {
        allocations.set(
          allocation.billId,
          (allocations.get(allocation.billId) ?? 0) + allocation.amountCents,
        );
      }
    }
    return [...allocations].map(([billId, amountCents]) => ({ billId, amountCents }));
  }

  return oldestFirst(paymentAmountCents, openBills);
}

function oldestFirst(amount: number, bills: BillForAllocation[]): PaymentAllocation[] {
  const sorted = [...bills].sort((a, b) => {
    if (a.dueDate && b.dueDate) {
      const cmp = a.dueDate.localeCompare(b.dueDate);
      if (cmp !== 0) return cmp;
    } else if (a.dueDate) {
      return -1;
    } else if (b.dueDate) {
      return 1;
    }
    return 0;
  });

  const allocations: PaymentAllocation[] = [];
  let remaining = amount;

  for (const bill of sorted) {
    if (remaining <= 0) break;

    const outstanding = outstandingCents(bill);
    if (outstanding <= 0) continue;

    const applied = Math.min(remaining, outstanding);
    allocations.push({ billId: bill.id, amountCents: applied });
    remaining -= applied;
  }

  return allocations;
}

// -- Cent validation --

function assertCents(value: number, label: string = "value"): number {
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    throw new Error(`${label} must be an integer number of cents`);
  }
  return value;
}

function assertPositiveCents(value: number, label: string = "value"): number {
  assertCents(value, label);
  if (value <= 0) {
    throw new Error(`${label} must be positive`);
  }
  return value;
}
