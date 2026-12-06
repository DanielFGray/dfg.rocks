import type {
  Adjustment as AdjustmentResponse,
  BillDetailResponse as BillDetailResponseType,
  CreditApplication as CreditApplicationResponse,
  Discount as DiscountResponse,
  Refund as RefundResponse,
  TaxRate as TaxRateResponse,
} from "../../shared/schemas.js";
import type { Schema } from "effect";
import {
  BillColumns,
  BillLineItemColumns,
  BillAdjustmentRow,
  CreditApplicationRow,
  DiscountColumns,
  TaxRateColumns,
  RefundColumns,
} from "../services/billingLedger.js";

type Row<S> = Schema.Schema.Type<S>;

// Wire forms of billing rows for the admin billing endpoints.
export function serializeAdjustment(a: Row<typeof BillAdjustmentRow>): AdjustmentResponse {
  return {
    id: a.id,
    bill_id: a.bill_id,
    amount_cents: a.amount_cents,
    reason: a.reason,
    created_at: a.created_at,
  };
}

export function serializeRefund(r: Row<typeof RefundColumns>): RefundResponse {
  return {
    id: r.id,
    payment_id: r.payment_id,
    amount_cents: r.amount_cents,
    reason: r.reason,
    created_by: r.created_by,
    refunded_at: r.refunded_at,
    notes: r.notes,
    created_at: r.created_at,
  };
}

export function serializeCreditApplication(
  ca: Row<typeof CreditApplicationRow>,
): CreditApplicationResponse {
  return {
    id: ca.id,
    credit_id: ca.credit_id,
    bill_id: ca.bill_id,
    amount_cents: ca.amount_cents,
    created_at: ca.created_at,
  };
}

export function serializeDiscount(d: Row<typeof DiscountColumns>): DiscountResponse {
  return {
    ...d,
    discount_type: d.discount_type as DiscountResponse["discount_type"],
    applies_to: d.applies_to as DiscountResponse["applies_to"],
  };
}

export function serializeTaxRate(r: Row<typeof TaxRateColumns>): TaxRateResponse {
  return {
    ...r,
    rate_percent: Number(r.rate_percent),
    applies_to: r.applies_to as TaxRateResponse["applies_to"],
  };
}

export function mapBillDetail(
  detail: {
    lineItems: ReadonlyArray<Row<typeof BillLineItemColumns>>;
    adjustments: ReadonlyArray<Row<typeof BillAdjustmentRow>>;
    creditApplications: ReadonlyArray<Row<typeof CreditApplicationRow>>;
  },
  bill: Row<typeof BillColumns>,
): BillDetailResponseType {
  return {
    ...bill,
    line_items: detail.lineItems,
    adjustments: detail.adjustments,
    credit_applications: detail.creditApplications,
  };
}
