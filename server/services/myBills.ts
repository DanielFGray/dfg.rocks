import { Effect, Context, Layer, Schema } from "effect";
import { sql } from "kysely";
import { visitorDb } from "@danielfgray/stompbox/visitor";
import type { PublicDB } from "../visitor.js";
import { isPastDue } from "../../shared/dateRanges.js";
import { Pdf } from "./pdf.js";
import { BillingLedger } from "./billingLedger.js";
import { NotFound } from "@danielfgray/stompbox/http";
import { Denied } from "../../shared/api/errors.js";
import { isPayableAmount } from "../../shared/billPayment.js";

/**
 * This file's queries, typed by the generated tables and run on the visitor
 * transaction that `withAuthContext` provides: every method here runs inside
 * one request's transaction, and row security limits what it reads.
 */
const visitor = visitorDb<PublicDB>();

export const BillRow = Schema.Struct({
  id: Schema.String,
  payer_id: Schema.String,
  bill_number: Schema.Finite,
  status: Schema.Literals(["cancelled", "draft", "issued", "paid", "void"]),
  billing_period_start: Schema.String,
  billing_period_end: Schema.String,
  due_date: Schema.NullOr(Schema.String),
  subtotal_cents: Schema.Finite,
  discount_cents: Schema.Finite,
  tax_cents: Schema.Finite,
  total_cents: Schema.Finite,
  notes: Schema.NullOr(Schema.String),
  created_at: Schema.Date,
  updated_at: Schema.Date,
  issued_at: Schema.NullOr(Schema.Date),
  paid_at: Schema.NullOr(Schema.Date),
  cancelled_at: Schema.NullOr(Schema.Date),
  voided_at: Schema.NullOr(Schema.Date),
});

export const PaymentRow = Schema.Struct({
  id: Schema.String,
  payer_id: Schema.String,
  payment_number: Schema.Finite,
  amount_cents: Schema.Finite,
  method: Schema.Literals(["bank_transfer", "card", "cash", "check", "other"]),
  reference: Schema.NullOr(Schema.String),
  received_at: Schema.Date,
  notes: Schema.NullOr(Schema.String),
  created_at: Schema.Date,
  updated_at: Schema.Date,
});

export const CreditRow = Schema.Struct({
  id: Schema.String,
  payer_id: Schema.String,
  student_id: Schema.NullOr(Schema.String),
  amount_cents: Schema.Finite,
  reason: Schema.String,
  created_by: Schema.String,
  source_payment_id: Schema.NullOr(Schema.String),
  expires_at: Schema.NullOr(Schema.Date),
  consumed_at: Schema.NullOr(Schema.Date),
  created_at: Schema.Date,
});

const PayerRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
});

export const BillLineItemRow = Schema.Struct({
  id: Schema.String,
  bill_id: Schema.String,
  student_id: Schema.String,
  line_type: Schema.Literals(["adjustment", "credit", "fee", "lesson", "single_booking"]),
  description: Schema.String,
  quantity: Schema.Finite,
  unit_price_cents: Schema.Finite,
  amount_cents: Schema.Finite,
  lesson_id: Schema.NullOr(Schema.String),
  created_at: Schema.Date,
});

export const BillAdjustmentRow = Schema.Struct({
  id: Schema.String,
  bill_id: Schema.String,
  amount_cents: Schema.Finite,
  reason: Schema.String,
  created_by: Schema.String,
  created_at: Schema.Date,
});

export const CreditApplicationRow = Schema.Struct({
  id: Schema.String,
  credit_id: Schema.String,
  bill_id: Schema.String,
  amount_cents: Schema.Finite,
  created_at: Schema.Date,
});

export const PaymentAllocationRow = Schema.Struct({
  id: Schema.String,
  payment_id: Schema.String,
  bill_id: Schema.String,
  bill_number: Schema.Finite,
  amount_cents: Schema.Finite,
  created_at: Schema.Date,
});

const ReceiptAllocationRow = Schema.Struct({
  bill_number: Schema.Finite,
  amount_cents: Schema.Finite,
});

/**
 * The member-facing billing views. Every query runs under the caller's RLS,
 * which shows the ledgers of the caller and of each family billing contact the
 * caller shares a family with; a row RLS hides is a 404.
 */
export class MyBills extends Context.Service<MyBills>()("dfg-rocks/myBills", {
  make: Effect.gen(function* () {
    const pdf = yield* Pdf;
    const ledger = yield* BillingLedger;

    // What the payments recorded against the bill add up to, as RLS shows them to the caller.
    const paymentsAllocatedTo = (billId: string) =>
      visitor
        .one(Schema.Struct({ cents: Schema.Finite }), (k) =>
          k
            .selectFrom("app_public.payment_allocations")
            .select(sql<number>`coalesce(sum(amount_cents), 0)::int`.as("cents"))
            .where("bill_id", "=", billId),
        )
        .pipe(Effect.map((row) => row.cents));

    const billDetail = Effect.fn("MyBills.billDetail")(function* (billId: string) {
      const bill = yield* visitor.maybe(BillRow, (k) =>
        k.selectFrom("app_public.bills").selectAll().where("id", "=", billId),
      );
      const found = yield* Effect.fromOption(bill, () =>
        new NotFound({ message: "Bill not found" }),
      );

      const lineItems = yield* visitor.all(BillLineItemRow, (k) =>
        k
          .selectFrom("app_public.bill_line_items")
          .selectAll()
          .where("bill_id", "=", billId)
          .orderBy("created_at"),
      );

      const adjustments = yield* visitor.all(BillAdjustmentRow, (k) =>
        k
          .selectFrom("app_public.bill_adjustments")
          .selectAll()
          .where("bill_id", "=", billId)
          .orderBy("created_at"),
      );

      const creditApplications = yield* visitor.all(CreditApplicationRow, (k) =>
        k
          .selectFrom("app_public.credit_applications")
          .selectAll()
          .where("bill_id", "=", billId)
          .orderBy("created_at"),
      );

      const paidCents = yield* paymentsAllocatedTo(billId);
      return {
        ...found,
        lineItems,
        adjustments,
        creditApplications,
        outstandingCents: outstandingCents(found, adjustments, creditApplications, paidCents),
      };
    });

    return {
      overview: Effect.fn("MyBills.overview")(function* () {
        const bills = yield* visitor.all(BillRow, (k) =>
          k.selectFrom("app_public.bills").selectAll().orderBy("created_at", "desc"),
        );

        const payments = yield* visitor.all(PaymentRow, (k) =>
          k.selectFrom("app_public.payments").selectAll().orderBy("received_at", "desc"),
        );

        const credits = yield* visitor.all(CreditRow, (k) =>
          k.selectFrom("app_public.credits").selectAll().orderBy("created_at", "desc"),
        );

        // Balances add up across payers, so the overview sums each visible ledger.
        const payerIds = new Set([...bills, ...payments, ...credits].map((row) => row.payer_id));
        const ledgerBalance = (yield* Effect.forEach(payerIds, (payerId) =>
          ledger.getPayerBalance(payerId),
        )).reduce(
          (sum, balance) => ({
            outstandingCents: sum.outstandingCents + balance.outstandingCents,
            creditBalanceCents: sum.creditBalanceCents + balance.creditBalanceCents,
            overdueCents: sum.overdueCents + balance.overdueCents,
          }),
          { outstandingCents: 0, creditBalanceCents: 0, overdueCents: 0 },
        );
        const grossOutstandingCents = bills
          .filter((b) => b.status === "issued" || b.status === "paid")
          .reduce((sum, b) => sum + b.total_cents, 0);

        const overdueBills = bills.filter(
          (b) => b.status === "issued" && b.due_date && isPastDue(b.due_date),
        );
        const openBills = bills.filter((b) => b.status === "issued" || b.status === "draft");
        const recentPayments = payments.slice(0, 10);

        return {
          balance: {
            outstanding_cents: ledgerBalance.outstandingCents,
            credit_balance_cents: ledgerBalance.creditBalanceCents,
            available_credit_cents: ledgerBalance.creditBalanceCents,
            overdue_cents: ledgerBalance.overdueCents,
            gross_outstanding_cents: grossOutstandingCents,
            net_due_cents: Math.max(
              0,
              ledgerBalance.outstandingCents - ledgerBalance.creditBalanceCents,
            ),
          },
          open_bills: openBills,
          overdue_bills: overdueBills,
          recent_payments: recentPayments,
          credits: credits,
        };
      }),

      bills: Effect.fn("MyBills.bills")(function* () {
        return yield* visitor.all(BillRow, (k) =>
          k.selectFrom("app_public.bills").selectAll().orderBy("created_at", "desc"),
        );
      }),

      billDetail,

      /**
       * The bill a payer is about to pay online, when `amountCents` is an amount they may pay: the
       * bill is issued and the amount is from half its open balance up to all of it.
       */
      payableBill: Effect.fn("MyBills.payableBill")(function* (billId: string, amountCents: number) {
        const detail = yield* billDetail(billId);
        if (detail.status !== "issued" || !isPayableAmount(detail.outstandingCents, amountCents)) {
          return yield* new Denied({
            message: "That amount cannot be paid on this bill",
          });
        }
        return {
          id: detail.id,
          billNumber: detail.bill_number,
          payerId: detail.payer_id,
        };
      }),

      payments: Effect.fn("MyBills.payments")(function* () {
        return yield* visitor.all(PaymentRow, (k) =>
          k.selectFrom("app_public.payments").selectAll().orderBy("received_at", "desc"),
        );
      }),

      paymentDetail: Effect.fn("MyBills.paymentDetail")(function* (paymentId: string) {
        const payment = yield* visitor.maybe(PaymentRow, (k) =>
          k.selectFrom("app_public.payments").selectAll().where("id", "=", paymentId),
        );
        const found = yield* Effect.fromOption(payment, () =>
          new NotFound({ message: "Payment not found" }),
        );
        const allocations = yield* visitor.all(PaymentAllocationRow, (k) =>
          k
            .selectFrom("app_public.payment_allocations as pa")
            .innerJoin("app_public.bills as b", "b.id", "pa.bill_id")
            .select([
              "pa.id",
              "pa.payment_id",
              "pa.bill_id",
              "b.bill_number",
              "pa.amount_cents",
              "pa.created_at",
            ])
            .where("pa.payment_id", "=", paymentId)
            .orderBy("pa.created_at"),
        );

        return {
          ...found,
          allocations,
        };
      }),

      credits: Effect.fn("MyBills.credits")(function* () {
        return yield* visitor.all(CreditRow, (k) =>
          k.selectFrom("app_public.credits").selectAll().orderBy("created_at", "desc"),
        );
      }),

      billPdf: Effect.fn("MyBills.billPdf")(function* (billId: string) {
        const bill = yield* visitor.maybe(BillRow, (k) =>
          k.selectFrom("app_public.bills").selectAll().where("id", "=", billId),
        );
        const found = yield* Effect.fromOption(bill, () =>
          new NotFound({ message: "Bill not found" }),
        );
        const payer = yield* Effect.fromOption(
          yield* visitor.maybe(
            PayerRow,
            (k) =>
              k
                .selectFrom("app_public.users")
                .select(["id", sql<string>`coalesce(name, username)`.as("name")])
                .where("id", "=", found.payer_id),
          ),
          () => new NotFound({ message: "Payer not found" }),
        );

        const lineItems = yield* visitor.all(BillLineItemRow, (k) =>
          k
            .selectFrom("app_public.bill_line_items")
            .selectAll()
            .where("bill_id", "=", billId)
            .orderBy("created_at"),
        );

        const buffer = yield* pdf.generateBillPdf({
          payerName: payer.name,
          billNumber: found.bill_number,
          status: found.status,
          billingPeriodStart: found.billing_period_start,
          billingPeriodEnd: found.billing_period_end,
          dueDate: found.due_date,
          issuedAt: found.issued_at
            ? found.issued_at.toISOString().slice(0, 10)
            : null,
          paidAt: found.paid_at
            ? found.paid_at.toISOString().slice(0, 10)
            : null,
          createdAt: found.created_at.toISOString().slice(0, 10),
          lineItems: lineItems.map((li) => ({
            description: li.description,
            lineType: li.line_type,
            quantity: li.quantity,
            unitPriceCents: li.unit_price_cents,
            amountCents: li.amount_cents,
          })),
          subtotalCents: found.subtotal_cents,
          discountCents: found.discount_cents,
          taxCents: found.tax_cents,
          totalCents: found.total_cents,
        });

        return buffer;
      }),

      paymentReceipt: Effect.fn("MyBills.paymentReceipt")(function* (paymentId: string) {
        const payment = yield* visitor.maybe(PaymentRow, (k) =>
          k.selectFrom("app_public.payments").selectAll().where("id", "=", paymentId),
        );
        const found = yield* Effect.fromOption(payment, () =>
          new NotFound({ message: "Payment not found" }),
        );
        const payer = yield* Effect.fromOption(
          yield* visitor.maybe(
            PayerRow,
            (k) =>
              k
                .selectFrom("app_public.users")
                .select(["id", sql<string>`coalesce(name, username)`.as("name")])
                .where("id", "=", found.payer_id),
          ),
          () => new NotFound({ message: "Payer not found" }),
        );

        const allocations = yield* visitor.all(ReceiptAllocationRow, (k) =>
          k
            .selectFrom("app_public.payment_allocations as pa")
            .innerJoin("app_public.bills as b", "b.id", "pa.bill_id")
            .select(["b.bill_number", "pa.amount_cents"])
            .where("pa.payment_id", "=", paymentId),
        );

        const buffer = yield* pdf.generateReceiptPdf({
          payerName: payer.name,
          paymentNumber: found.payment_number,
          amountCents: found.amount_cents,
          method: found.method,
          reference: found.reference ?? null,
          receivedAt: found.received_at.toISOString().slice(0, 10),
          allocations: allocations.map((a) => ({
            billNumber: a.bill_number,
            amountCents: a.amount_cents,
          })),
        });

        return buffer;
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(Pdf.layer, BillingLedger.layer)),
  );
}

/** What a bill still asks of its payer, or zero for a bill that is not issued. */
function outstandingCents(
  bill: { total_cents: number; status: string },
  adjustments: ReadonlyArray<{ amount_cents: number }>,
  creditApplications: ReadonlyArray<{ amount_cents: number }>,
  paidCents: number,
): number {
  if (bill.status !== "issued") return 0;
  const sum = (rows: ReadonlyArray<{ amount_cents: number }>) =>
    rows.reduce((total, row) => total + row.amount_cents, 0);
  return Math.max(0, bill.total_cents + sum(adjustments) - sum(creditApplications) - paidCents);
}
