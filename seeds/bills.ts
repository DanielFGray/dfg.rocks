/** A bill with its lines and, when money arrived, the payment that carries it. */
import { Effect } from "effect";
import { sql } from "kysely";
import { now, row, uuid, type Row } from "./kit.js";
import type { Context } from "./people.js";

export interface BillLine {
  readonly studentId: string;
  readonly type: "lesson" | "single_booking" | "fee" | "adjustment" | "credit";
  readonly description: string;
  readonly cents: number;
  readonly lessonId?: string;
}

export const bill = Effect.fn("Seeds.bill")(function* (
  context: Context,
  input: {
    payerId: string;
    status: "draft" | "issued" | "paid" | "cancelled" | "void";
    lines: ReadonlyArray<BillLine>;
    /** Days from today; negative is overdue. */
    dueIn?: number;
    discountCents?: number;
    taxCents?: number;
  },
) {
  const { calendar } = context;
  const id = yield* uuid;
  const subtotal = input.lines.reduce((sum, line) => sum + line.cents, 0);
  const discount = input.discountCents ?? 0;
  const tax = input.taxCents ?? 0;
  const issued = input.status !== "draft";
  const rows: Array<Row> = [
    row("app_public.bills", {
      id,
      payer_id: input.payerId,
      bill_number: sql<number>`app_public.next_bill_number()`,
      status: input.status,
      billing_period_start: calendar.date(-30),
      billing_period_end: calendar.date(-1),
      due_date: calendar.date(input.dueIn ?? 14),
      subtotal_cents: subtotal,
      discount_cents: discount,
      tax_cents: tax,
      total_cents: subtotal - discount + tax,
      issued_at: issued ? now : null,
      paid_at: input.status === "paid" ? now : null,
      cancelled_at: input.status === "cancelled" ? now : null,
      voided_at: input.status === "void" ? now : null,
      notes: input.status === "void" ? "Raised twice by mistake." : null,
    }),
    ...input.lines.map((line) =>
      row("app_public.bill_line_items", {
        bill_id: id,
        student_id: line.studentId,
        line_type: line.type,
        description: line.description,
        unit_price_cents: line.cents,
        amount_cents: line.cents,
        lesson_id: line.lessonId ?? null,
      }),
    ),
  ];
  if (issued) {
    rows.push(row("app_public.bill_notifications", { bill_id: id, channel: "portal" }));
  }
  return { id, totalCents: subtotal - discount + tax, rows };
});

/** A payment, allocated to one bill. */
export const payment = Effect.fn("Seeds.payment")(function* (input: {
  payerId: string;
  billId: string;
  cents: number;
  /** What the bill takes of it; the rest is the payer's to spend. */
  allocateCents?: number;
  method: "cash" | "check" | "card" | "bank_transfer" | "other";
}) {
  const id = yield* uuid;
  return {
    id,
    rows: [
      row("app_public.payments", {
        id,
        payer_id: input.payerId,
        payment_number: sql<number>`app_public.next_payment_number()`,
        amount_cents: input.cents,
        method: input.method,
        reference: input.method === "card" ? `pi_seed_${id}` : null,
      }),
      row("app_public.payment_allocations", {
        payment_id: id,
        bill_id: input.billId,
        amount_cents: input.allocateCents ?? input.cents,
      }),
    ],
  };
});
