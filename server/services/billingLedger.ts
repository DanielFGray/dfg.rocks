import { Clock, Effect, Option, Context, Layer, Schema } from "effect";
import { sql } from "kysely";
import type { DB } from "../../generated/db.js";
import { allocatePayment } from "./billingCalculation.js";
import { isFirstOfMonth } from "./recurringSchedule.js";
import { ownerDb, visitorDb } from "@danielfgray/stompbox/visitor";
import {
  BillNotFoundError,
  CreditNotFoundError,
  CrossPayerError,
  InvalidStateError,
  PaymentNotFoundError,
  RefundExceedsPaymentError,
  ValidationError,
} from "../../shared/api/errors.js";
import { NotFound } from "@danielfgray/stompbox/http";
import { Denied } from "../../shared/api/errors.js";

const owner = ownerDb<DB>();
const visitor = visitorDb<DB>();

export interface CreateBillInput {
  payerId: string;
  billingPeriodStart: string;
  billingPeriodEnd: string;
  dueDate?: string;
  lineItems: Array<{
    studentId: string;
    lineType: "lesson" | "single_booking" | "fee" | "adjustment" | "credit";
    description: string;
    quantity: number;
    unitPriceCents: number;
    amountCents: number;
    lessonId?: string | null;
  }>;
  discountCents?: number;
  taxCents?: number;
  notes?: string;
}

export interface RecordPaymentInput {
  payerId: string;
  amountCents: number;
  method: "cash" | "check" | "bank_transfer" | "other" | "card";
  reference?: string | null;
  receivedAt?: Date;
  notes?: string;
  allocations: Array<{
    billId: string;
    amountCents: number;
  }>;
}

export interface ApplyCreditInput {
  creditId: string;
  billId: string;
  amountCents: number;
}

export interface CreateAdjustmentInput {
  billId: string;
  amountCents: number;
  reason: string;
}

export interface ProcessRefundInput {
  paymentId: string;
  amountCents: number;
  reason: string;
  notes?: string;
}

export interface IssueCreditInput {
  payerId: string;
  studentId?: string | null;
  amountCents: number;
  reason: string;
  expiresAt?: Date | null;
}

export interface VoidBillInput {
  billId: string;
  reason: string;
}

export interface PayerBalance {
  outstandingCents: number;
  creditBalanceCents: number;
  overdueCents: number;
}

export interface DiscountInput {
  payerId: string;
  label: string;
  discountType: "percentage" | "fixed";
  discountValue: number;
  appliesTo: "all" | "tuition" | "fees";
  effectiveFrom: string;
  effectiveUntil?: string | null;
  isActive?: boolean;
}

export interface TaxRateInput {
  label: string;
  jurisdiction: string;
  ratePercent: number;
  appliesTo: "all" | "tuition" | "fees";
  effectiveFrom: string;
  effectiveUntil?: string | null;
}

export interface TaxExemptionInput {
  payerId: string;
  taxRateId: string;
  exemptionReason: string;
  effectiveFrom: string;
  effectiveUntil?: string | null;
}

export class BillingLedger extends Context.Service<BillingLedger>()("dfg-rocks/billingLedger", {
  make: Effect.succeed({
      /**
       * Runs daily for the current America/Chicago month. The database function skips a month
       * that it already billed, so each daily run is safe.
       */
      issueMonthly: Effect.fn("BillingLedger.issueMonthly")(function* () {
        const now = new Date(yield* Clock.currentTimeMillis);
        const parts = new Intl.DateTimeFormat("en-CA", {
          timeZone: "America/Chicago",
          year: "numeric",
          month: "2-digit",
        }).formatToParts(now);
        const month = parts.find((part) => part.type === "month")?.value;
        const year = parts.find((part) => part.type === "year")?.value;
        const rows = yield* owner.all(MonthlyRawResultRow, (k) =>
          k.selectNoFrom(
            sql`app_public.issue_monthly_bills_for_month(${year + "-" + month + "-01"}::date)`.as(
              "result",
            ),
          ),
        );
        const result = yield* Schema.decodeUnknownEffect(MonthlyBillingResult)(
          rows[0]?.result,
        ).pipe(Effect.orDie);
        yield* Effect.logInfo("Monthly billing completed", result);
        if (result.errors > 0) yield* Effect.logWarning("Monthly billing reported errors", result);
        return result;
      }),
      createBill: Effect.fn("createBill")(function* (input: CreateBillInput) {
        const subtotalCents = input.lineItems.reduce((sum, li) => sum + li.amountCents, 0);
        const discountCents = input.discountCents ?? 0;
        const taxCents = input.taxCents ?? 0;
        const totalCents = subtotalCents - discountCents + taxCents;

        if (totalCents < 0) {
          return yield* new InvalidStateError({ message: "Bill total cannot be negative" });
        }

        const billNumberRow = yield* visitor.one(
          Schema.Struct({ n: Schema.Finite }),
          (k) =>
            k
              .selectFrom(k.selectNoFrom(() => sql<number>`app_public.next_bill_number()`.as("n")).as("t"))
              .select(sql<number>`t.n`.as("n")),
        );
        const billNumber = billNumberRow.n;

        const b = yield* visitor.one(
          CreateBillResult,
          (k) =>
            k
              .insertInto("app_public.bills")
              .values({
                payer_id: input.payerId,
                bill_number: billNumber,
                billing_period_start: input.billingPeriodStart,
                billing_period_end: input.billingPeriodEnd,
                due_date: input.dueDate ?? null,
                subtotal_cents: subtotalCents,
                discount_cents: discountCents,
                tax_cents: taxCents,
                total_cents: totalCents,
                notes: input.notes ?? null,
              })
              .returning([
                "id",
                "payer_id",
                "bill_number",
                "status",
                "billing_period_start",
                "billing_period_end",
                "due_date",
                "subtotal_cents",
                "discount_cents",
                "tax_cents",
                "total_cents",
                "discount_details",
                "tax_details",
                "notes",
                "created_at",
                "updated_at",
                "issued_at",
                "paid_at",
                "cancelled_at",
                "voided_at",
              ]),
        );

        if (input.lineItems.length > 0) {
          yield* visitor.exec((k) =>
            k.insertInto("app_public.bill_line_items").values(
              input.lineItems.map((li) => ({
                bill_id: b.id,
                student_id: li.studentId,
                line_type: li.lineType,
                description: li.description,
                quantity: li.quantity,
                unit_price_cents: li.unitPriceCents,
                amount_cents: li.amountCents,
                lesson_id: li.lessonId ?? null,
              })),
            ),
          );
        }

        return b;
      }),

      issueBill: Effect.fn("issueBill")(function* (billId: string) {
        const issued = yield* visitor.maybe(
          BillColumns,
          (k) =>
            k
              .updateTable("app_public.bills")
              .set({ status: "issued", issued_at: sql`now()` })
              .where("id", "=", billId)
              .where("status", "=", "draft")
              .returningAll(),
        );

        if (Option.isSome(issued)) {
          return issued.value;
        }

        const existing = yield* visitor.maybe(
          Schema.Struct({ status: Schema.String }),
          (k) =>
            k
              .selectFrom("app_public.bills")
              .select((eb) => [
                "status",
                eb.fn("app_public.current_user_id").as("current_user_id"),
                eb.fn("app_public.current_user_role").as("current_user_role"),
              ])
              .where("id", "=", billId),
        );
        if (Option.isNone(existing)) {
          return yield* new BillNotFoundError({ message: "Bill not found" });
        }
        return yield* new InvalidStateError({
          message: `Cannot issue bill in status: ${existing.value.status}`,
        });
      }),

      getBill: Effect.fn("getBill")(function* (billId: string) {
        const [billResult, lineItemsResult, adjustmentsResult, creditApplicationsResult] = yield* Effect.all([
          visitor.all(BillColumns, (k) =>
            k.selectFrom("app_public.bills").selectAll().where("id", "=", billId),
          ),
          visitor.all(BillLineItemColumns, (k) =>
            k.selectFrom("app_public.bill_line_items").selectAll().where("bill_id", "=", billId).orderBy("created_at"),
          ),
          visitor.all(BillAdjustmentRow, (k) =>
            k.selectFrom("app_public.bill_adjustments").selectAll().where("bill_id", "=", billId).orderBy("created_at"),
          ),
          visitor.all(CreditApplicationRow, (k) =>
            k.selectFrom("app_public.credit_applications").selectAll().where("bill_id", "=", billId).orderBy("created_at"),
          ),
        ]);

        if (billResult.length === 0) {
          return null;
        }

        return {
          ...billResult[0],
          lineItems: lineItemsResult,
          adjustments: adjustmentsResult,
          creditApplications: creditApplicationsResult,
};
      }),

      billLineItems: Effect.fn("billLineItems")(function* (billId: string) {
        const items = yield* visitor.all(BillLineItemColumns, (k) =>
          k.selectFrom("app_public.bill_line_items").selectAll().where("bill_id", "=", billId).orderBy("created_at"),
        );
        return items;
      }),

      listPayerBills: Effect.fn("listPayerBills")(function* (payerId: string) {
        return yield* visitor.all(BillColumns, (k) =>
          k
            .selectFrom("app_public.bills")
            .selectAll()
            .where("payer_id", "=", payerId)
            .orderBy("created_at", "desc"),
        );
      }),

      // Single-booking bills for lessons in the month, newest lesson last. Cancelled
      // and voided bills are left out: nobody owes them.
      listLessonBills: Effect.fn("listLessonBills")(function* (billingMonth: string) {
        if (!isFirstOfMonth(billingMonth)) {
          return yield* new Denied({
            message: "month must be the first day of a month (YYYY-MM-01)",
          });
        }
        const rows = yield* visitor.all(LessonBillColumns, (k) =>
          k
            .selectFrom("app_public.bills as b")
            // A bill can carry several lines for one lesson (its price and its mileage): join one.
            .innerJoin("app_public.bill_line_items as bli", (join) =>
              join.onRef("bli.bill_id", "=", "b.id").on(
                "bli.id",
                "=",
                sql<string>`(select id from app_public.bill_line_items
                              where bill_id = b.id and lesson_id is not null
                              order by amount_cents desc, id limit 1)`,
              ),
            )
            .innerJoin("app_public.lessons as l", "l.id", "bli.lesson_id")
            .innerJoin("app_public.users as s", "s.id", "l.student_id")
            .innerJoin("app_public.users as p", "p.id", "b.payer_id")
            .select([
              "b.id as bill_id",
              "b.bill_number",
              "b.status",
              "b.total_cents",
              "b.payer_id",
              sql<string>`coalesce(p.name, p.username::text)`.as("payer_name"),
              "l.id as lesson_id",
              "l.scheduled_at",
              "s.id as student_id",
              sql<string>`coalesce(s.name, s.username::text)`.as("student_name"),
              ...billBalanceColumns,
            ])
            .where("b.status", "in", ["issued", "paid"])
            .where("b.billing_period_start", ">=", sql<string>`${billingMonth}::date`)
            .where(
              "b.billing_period_start",
              "<",
              sql<string>`(${billingMonth}::date + interval '1 month')::date`,
            )
            .orderBy("l.scheduled_at", "asc"),
        );
        return rows.map(({ adjustments, credits, payments, ...row }) => ({
          ...row,
          outstanding_cents: Math.max(
            0,
            row.total_cents + Number(adjustments) - Number(credits) - Number(payments),
          ),
        }));
      }),

      voidBill: Effect.fn("voidBill")(function* (input: VoidBillInput) {
        const bill = yield* visitor.maybe(
          Schema.Struct({ id: Schema.String, status: Schema.String, payer_id: Schema.String }),
          (k) =>
            k
              .selectFrom("app_public.bills")
              .select(["id", "status", "payer_id"])
              .where("id", "=", input.billId),
        );
        if (Option.isNone(bill)) {
          return yield* new BillNotFoundError({ message: "Bill not found" });
        }
        if (bill.value.status === "draft") {
          return yield* new InvalidStateError({
            message: "Cannot void a draft bill; cancel it instead",
          });
        }
        if (bill.value.status === "void") {
          return yield* new InvalidStateError({ message: "Bill is already voided" });
        }
        if (bill.value.status === "cancelled") {
          return yield* new InvalidStateError({ message: "Bill is already cancelled" });
        }

        return yield* visitor.one(
          BillColumns,
          (k) =>
            k
              .updateTable("app_public.bills")
              .set({
                status: "void",
                voided_at: sql`now()`,
                notes: sql<string>`case when notes is null or notes = '' then ${input.reason} else notes || E'\\nVoid reason: ' || ${input.reason} end`,
              })
              .where("id", "=", input.billId)
              .returningAll(),
        );
      }),

      cancelBill: Effect.fn("cancelBill")(function* (billId: string) {
        const cancelled = yield* visitor.maybe(
          BillColumns,
          (k) =>
            k
              .updateTable("app_public.bills")
              .set({ status: "cancelled", cancelled_at: sql`now()` })
              .where("id", "=", billId)
              .where("status", "=", "draft")
              .returningAll(),
        );

        if (Option.isSome(cancelled)) {
          return cancelled.value;
        }

        const existing = yield* visitor.maybe(
          Schema.Struct({ status: Schema.String }),
          (k) => k.selectFrom("app_public.bills").select("status").where("id", "=", billId),
        );
        if (Option.isNone(existing)) {
          return yield* new BillNotFoundError({ message: "Bill not found" });
        }
        return yield* new InvalidStateError({
          message: `Cannot cancel bill in status: ${existing.value.status}`,
        });
      }),

      recordPayment: Effect.fn("recordPayment")(function* (input: RecordPaymentInput) {
        if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
          return yield* new ValidationError({
            message: "Payment amount must be a positive number of cents",
          });
        }
        if (input.receivedAt && input.receivedAt > new Date()) {
          return yield* new ValidationError({ message: "Payment date cannot be in the future" });
        }

        const totalAllocated = input.allocations.reduce((sum, a) => sum + a.amountCents, 0);
        if (input.allocations.some((a) => !Number.isInteger(a.amountCents) || a.amountCents <= 0)) {
          return yield* new ValidationError({
            message: "Allocation amounts must be positive numbers of cents",
          });
        }
        if (input.allocations.length > 0 && totalAllocated > input.amountCents) {
          return yield* new InvalidStateError({
            message: `Allocation total (${totalAllocated}) cannot exceed payment amount (${input.amountCents})`,
          });
        }

          const bills = yield* visitor.all(
            PayerOpenBillRow,
            (k) =>
              k
                .selectFrom("app_public.bills as b")
                .select(["b.id", "b.total_cents", "b.due_date", "b.status", ...billBalanceColumns])
                .where("b.payer_id", "=", input.payerId)
                .where("b.status", "in", ["issued", "paid"])
                .orderBy("b.due_date", "asc")
                .orderBy("b.created_at", "asc"),
          );

          // Explicit allocations may name any bill, so check each one here with
          // typed errors before the allocator, which assumes the payer's open bills.
          const requestedByBill = new Map<string, number>();
          for (const a of input.allocations) {
            requestedByBill.set(a.billId, (requestedByBill.get(a.billId) ?? 0) + a.amountCents);
          }
          for (const [billId, requested] of requestedByBill) {
            const bill = yield* visitor.maybe(
              BillCheckColumns,
              (k) =>
                k
                  .selectFrom("app_public.bills as b")
                  .select(["b.payer_id", "b.status", "b.total_cents", ...billBalanceColumns])
                  .where("id", "=", billId),
            );
            if (Option.isNone(bill)) {
              return yield* new BillNotFoundError({ message: "Bill not found" });
            }
            if (bill.value.payer_id !== input.payerId) {
              return yield* new CrossPayerError({
                message: "Cannot allocate across different payers",
              });
            }
            if (bill.value.status !== "issued" && bill.value.status !== "paid") {
              return yield* new InvalidStateError({
                message: "Payments can only be allocated to issued bills",
              });
            }
            const outstanding = Math.max(
              0,
              bill.value.total_cents +
                Number(bill.value.adjustments) -
                Number(bill.value.credits) -
                Number(bill.value.payments),
            );
            if (requested > outstanding) {
              return yield* new InvalidStateError({
                message: `Allocation exceeds bill outstanding balance (${outstanding})`,
              });
            }
          }

          const allocations = allocatePayment({
            paymentAmountCents: input.amountCents,
            explicitAllocations: input.allocations.map((allocation) => ({
              billId: allocation.billId,
              amountCents: allocation.amountCents,
            })),
            bills: bills.map((bill) => ({
              id: bill.id,
              totalCents: bill.total_cents,
              adjustmentsCents: Number(bill.adjustments),
              creditsAppliedCents: Number(bill.credits),
              paidCents: Number(bill.payments),
              dueDate: bill.due_date,
              status: bill.status,
            })),
          });

          const paymentNumber = yield* visitor.one(
            PaymentNumberRow,
            (k) =>
              k
                .selectFrom(k.selectNoFrom(() => sql<number>`app_public.next_payment_number()`.as("n")).as("t"))
                .select(sql<number>`t.n`.as("n")),
          );

          const p = yield* visitor.one(
            PaymentColumns,
            (k) =>
              k
                .insertInto("app_public.payments")
                .values({
                  payer_id: input.payerId,
                  payment_number: paymentNumber.n,
                  amount_cents: input.amountCents,
                  method: input.method,
                  reference: input.reference ?? null,
                  received_at: input.receivedAt ?? new Date(),
                  notes: input.notes ?? null,
                })
                .returningAll(),
          );

          if (allocations.length > 0) {
            yield* visitor.exec((k) =>
              k.insertInto("app_public.payment_allocations").values(
                allocations.map((a) => ({
                  payment_id: p.id,
                  bill_id: a.billId,
                  amount_cents: a.amountCents,
                })),
              ),
            );
          }

          const allocatedCents = allocations.reduce(
            (sum, allocation) => sum + allocation.amountCents,
            0,
          );
          const excessCents = input.amountCents - allocatedCents;
          if (excessCents > 0) {
            yield* visitor.exec((k) =>
              k.insertInto("app_public.credits").values({
                payer_id: input.payerId,
                student_id: null,
                amount_cents: excessCents,
                reason: `Excess payment credit from payment ${p.payment_number}`,
                created_by: sql<string>`app_public.current_user_id()`,
                source_payment_id: p.id,
                expires_at: null,
                consumed_at: null,
              }),
            );
          }

          for (const billId of requestedByBill.keys()) {
            const balance = yield* visitor.one(
              BillOutstandingColumns,
              (k) =>
                k
                  .selectFrom("app_public.bills as b")
                  .select(["b.total_cents", "b.status", ...billBalanceColumns])
                  .where("b.id", "=", billId),
            );
            const outstanding =
              balance.total_cents +
              Number(balance.adjustments) -
              Number(balance.credits) -
              Number(balance.payments);
            if (outstanding <= 0 && balance.status === "issued") {
              yield* visitor.exec((k) =>
                k
                  .updateTable("app_public.bills")
                  .set({ status: "paid", paid_at: sql`now()` })
                  .where("id", "=", billId)
                  .returning("id"),
              );
            }
          }

          return p;
      }),

      listPayerPayments: Effect.fn("listPayerPayments")(function* (payerId: string) {
        return yield* visitor.all(PaymentColumns, (k) =>
          k
            .selectFrom("app_public.payments")
            .selectAll()
            .where("payer_id", "=", payerId)
            .orderBy("received_at", "desc"),
        );
      }),

      applyCredit: Effect.fn("applyCredit")(function* (input: ApplyCreditInput) {
          if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
            return yield* new ValidationError({
              message: "Credit application must be a positive number of cents",
            });
          }
          const bill = yield* visitor.maybe(
            BillCheckColumns,
            (k) =>
              k
                .selectFrom("app_public.bills")
                .select([
                  "payer_id",
                  "status",
                  "total_cents",
                  sql<number>`coalesce((select sum(amount_cents) from app_public.bill_adjustments where bill_id = app_public.bills.id), 0)`.as(
                    "adjustments",
                  ),
                  sql<number>`coalesce((select sum(amount_cents) from app_public.credit_applications where bill_id = app_public.bills.id), 0)`.as(
                    "credits",
                  ),
                  sql<number>`coalesce((select sum(amount_cents) from app_public.payment_allocations where bill_id = app_public.bills.id), 0)`.as(
                    "payments",
                  ),
                ])
                .where("id", "=", input.billId),
          );
          if (Option.isNone(bill)) {
            return yield* new BillNotFoundError({ message: "Bill not found" });
          }
          if (bill.value.status !== "issued" && bill.value.status !== "paid") {
            return yield* new InvalidStateError({
              message: "Credits can only be applied to issued bills",
            });
          }

          const credit = yield* visitor.maybe(
            CreditColumns,
            (k) =>
              k
                .selectFrom("app_public.credits")
                .selectAll()
                .where("id", "=", input.creditId)
                .forUpdate(),
          );
          if (Option.isNone(credit)) {
            return yield* new CreditNotFoundError({ message: "Credit not found" });
          }
          if (credit.value.consumed_at !== null) {
            return yield* new InvalidStateError({
              message: "Credit has already been fully consumed",
            });
          }
          if (credit.value.payer_id !== bill.value.payer_id) {
            return yield* new CrossPayerError({
              message: "Cannot allocate across different payers",
            });
          }

          const { remaining } = yield* visitor.one(RemainingRow, (k) =>
            k.selectNoFrom(
              sql<number>`app_public.credit_remaining_cents(${input.creditId})`.as("remaining"),
            ),
          );
          if (input.amountCents > remaining) {
            return yield* new InvalidStateError({
              message: `Credit remaining (${remaining}) is less than requested application (${input.amountCents})`,
            });
          }
          const outstanding = Math.max(
            0,
            bill.value.total_cents +
              Number(bill.value.adjustments) -
              Number(bill.value.credits) -
              Number(bill.value.payments),
          );
          if (input.amountCents > outstanding) {
            return yield* new InvalidStateError({
              message: `Credit application exceeds bill outstanding balance (${outstanding})`,
            });
          }

          const application = yield* visitor.one(
            CreditApplicationRow,
            (k) =>
              k
                .insertInto("app_public.credit_applications")
                .values({
                  credit_id: input.creditId,
                  bill_id: input.billId,
                  amount_cents: input.amountCents,
                })
                .returningAll(),
          );
          if (outstanding - input.amountCents <= 0 && bill.value.status === "issued") {
            yield* visitor.exec((k) =>
              k
                .updateTable("app_public.bills")
                .set({ status: "paid", paid_at: sql`now()` })
                .where("id", "=", input.billId)
                .returning("id"),
            );
          }
          return application;
      }),

      createAdjustment: Effect.fn("createAdjustment")(function* (input: CreateAdjustmentInput) {
        if (!Number.isInteger(input.amountCents) || input.amountCents === 0) {
          return yield* new ValidationError({
            message: "Adjustment must be a non-zero number of cents",
          });
        }
        if (!input.reason || input.reason.trim().length === 0) {
          return yield* new ValidationError({ message: "Reason is required for an adjustment" });
        }
          const bill = yield* visitor.maybe(
            Schema.Struct({ id: Schema.String, status: Schema.String }),
            (k) =>
              k
                .selectFrom("app_public.bills")
                .select(["id", "status"])
                .where("id", "=", input.billId),
          );
          if (Option.isNone(bill)) {
            return yield* new BillNotFoundError({ message: "Bill not found" });
          }
          if (bill.value.status === "draft") {
            return yield* new InvalidStateError({
              message: "Cannot adjust a draft bill; add line items instead",
            });
          }
          if (bill.value.status === "void" || bill.value.status === "cancelled") {
            return yield* new InvalidStateError({
              message: "Cannot adjust a cancelled or voided bill",
            });
          }

          const userId = yield* visitor.one(
            UserIdRow,
            (k) =>
              k
                .selectFrom(k.selectNoFrom(() => sql<string>`app_public.current_user_id()`.as("uid")).as("t"))
                .select(sql<string>`t.uid`.as("user_id")),
          );

          return yield* visitor.one(
            BillAdjustmentRow,
            (k) =>
              k
                .insertInto("app_public.bill_adjustments")
                .values({
                  bill_id: input.billId,
                  amount_cents: input.amountCents,
                  reason: input.reason,
                  created_by: userId.user_id,
                })
                .returningAll(),
          );
      }),

      processRefund: Effect.fn("processRefund")(function* (input: ProcessRefundInput) {

          const payment = yield* visitor.maybe(
            PaymentColumns,
            (k) =>
              k.selectFrom("app_public.payments").selectAll().where("id", "=", input.paymentId),
          );
          if (Option.isNone(payment)) {
            return yield* new PaymentNotFoundError({ message: "Payment not found" });
          }

          const totalRefunded = yield* visitor.one(
            RefundSumRow,
            (k) =>
              k
                .selectFrom("app_public.refunds")
                .select(sql<number>`COALESCE(SUM(amount_cents), 0)`.as("total_refunded"))
                .where("payment_id", "=", input.paymentId)
                .where("reversed_at", "is", null),
          );

          const remaining = payment.value.amount_cents - totalRefunded.total_refunded;
          if (input.amountCents > remaining) {
            return yield* new RefundExceedsPaymentError({
              message: "Refund exceeds unrefunded payment portion",
            });
          }

          const userId = yield* visitor.one(
            UserIdRow,
            (k) =>
              k
                .selectFrom(k.selectNoFrom(() => sql<string>`app_public.current_user_id()`.as("uid")).as("t"))
                .select(sql<string>`t.uid`.as("user_id")),
          );

          return yield* visitor.one(
            RefundColumns,
            (k) =>
              k
                .insertInto("app_public.refunds")
                .values({
                  payment_id: input.paymentId,
                  amount_cents: input.amountCents,
                  reason: input.reason,
                  created_by: userId.user_id,
                  refunded_at: sql`now()`,
                  notes: input.notes ?? null,
                })
                .returningAll(),
          );
      }),

      listPayerCredits: Effect.fn("listPayerCredits")(function* (payerId: string) {
        return yield* visitor.all(CreditColumns, (k) =>
          k
            .selectFrom("app_public.credits")
            .selectAll()
            .where("payer_id", "=", payerId)
            .orderBy("created_at", "desc"),
        );
      }),

      issueCredit: Effect.fn("issueCredit")(function* (input: IssueCreditInput) {
        if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
          return yield* new ValidationError({
            message: "Credit amount must be a positive number of cents",
          });
        }
        if (!input.reason || input.reason.trim().length === 0) {
          return yield* new ValidationError({
            message: "Reason is required when issuing a credit",
          });
        }

        const userId = yield* visitor.one(
          UserIdRow,
          (k) =>
            k
              .selectFrom(
                k.selectNoFrom(() => sql<string>`app_public.current_user_id()`.as("uid")).as("t"),
              )
              .select(sql<string>`t.uid`.as("user_id")),
        );

        return yield* visitor.one(
          CreditColumns,
          (k) =>
            k
              .insertInto("app_public.credits")
              .values({
                payer_id: input.payerId,
                student_id: input.studentId ?? null,
                amount_cents: input.amountCents,
                reason: input.reason,
                created_by: userId.user_id,
                expires_at: input.expiresAt ?? null,
              })
              .returningAll(),
        );
      }),

      getPayerBalance: Effect.fn("getPayerBalance")(function* (payerId: string) {
        const bills = yield* visitor.all(PayerBillSummaryRow, (k) =>
          k
            .selectFrom("app_public.bills")
            .select(["id", "status", "total_cents", "due_date"])
            .where("payer_id", "=", payerId),
        );

        const billIds = bills.map((b) => b.id);
        const adjustments = billIds.length
          ? yield* visitor.all(AdjustmentAmountRow, (k) =>
              k
                .selectFrom("app_public.bill_adjustments")
                .select(["bill_id", "amount_cents"])
                .where("bill_id", "in", billIds),
            )
          : [];
        const creditApplications = billIds.length
          ? yield* visitor.all(CreditApplicationAmountRow, (k) =>
              k
                .selectFrom("app_public.credit_applications")
                .select(["bill_id", "amount_cents"])
                .where("bill_id", "in", billIds),
            )
          : [];

        const payments = yield* visitor.all(PaymentAmountRow, (k) =>
          k
            .selectFrom("app_public.payments")
            .select(["id", "amount_cents"])
            .where("payer_id", "=", payerId),
        );

        const paymentIds = payments.map((p) => p.id);

        const allocations = paymentIds.length
          ? yield* visitor.all(AllocationRow, (k) =>
              k
                .selectFrom("app_public.payment_allocations")
                .select(["payment_id", "bill_id", "amount_cents"])
                .where("payment_id", "in", paymentIds),
            )
          : [];
        const refunds = paymentIds.length
          ? yield* visitor.all(RefundRow, (k) =>
              k
                .selectFrom("app_public.refunds")
                .select(["payment_id", "amount_cents"])
                .where("payment_id", "in", paymentIds)
                .where("reversed_at", "is", null),
            )
          : [];
        const refundedByPayment = new Map<string, number>();
        for (const r of refunds)
          refundedByPayment.set(
            r.payment_id,
            (refundedByPayment.get(r.payment_id) ?? 0) + r.amount_cents,
          );
        const allocationByBill = new Map<string, number>();
        const allocationByPayment = new Map<string, number>();
        for (const a of allocations) {
          allocationByBill.set(a.bill_id, (allocationByBill.get(a.bill_id) ?? 0) + a.amount_cents);
          allocationByPayment.set(
            a.payment_id,
            (allocationByPayment.get(a.payment_id) ?? 0) + a.amount_cents,
          );
        }
        const adjustmentByBill = new Map<string, number>();
        for (const a of adjustments)
          adjustmentByBill.set(a.bill_id, (adjustmentByBill.get(a.bill_id) ?? 0) + a.amount_cents);
        const creditByBill = new Map<string, number>();
        for (const a of creditApplications)
          creditByBill.set(a.bill_id, (creditByBill.get(a.bill_id) ?? 0) + a.amount_cents);

        const issuedBillsTotal = bills
          .filter((b) => b.status === "issued" || b.status === "paid")
          .reduce(
            (sum, b) =>
              sum +
              b.total_cents +
              (adjustmentByBill.get(b.id) ?? 0) -
              (creditByBill.get(b.id) ?? 0),
            0,
          );

        const effectiveAllocated = allocations.reduce((sum, a) => {
          const payment = payments.find((p) => p.id === a.payment_id);
          const refunded = refundedByPayment.get(a.payment_id) ?? 0;
          const allocated = allocationByPayment.get(a.payment_id) ?? 0;
          return (
            sum +
            Math.min(
              a.amount_cents,
              (Math.max(0, (payment?.amount_cents ?? 0) - refunded) * a.amount_cents) /
                Math.max(1, allocated),
            )
          );
        }, 0);
        const outstandingCents = Math.max(0, issuedBillsTotal - Math.floor(effectiveAllocated));
        const effectiveAllocatedByBill = new Map<string, number>();
        for (const a of allocations) {
          const payment = payments.find((p) => p.id === a.payment_id);
          const refunded = refundedByPayment.get(a.payment_id) ?? 0;
          const allocated = allocationByPayment.get(a.payment_id) ?? 0;
          const effective = Math.min(
            a.amount_cents,
            (Math.max(0, (payment?.amount_cents ?? 0) - refunded) * a.amount_cents) /
              Math.max(1, allocated),
          );
          effectiveAllocatedByBill.set(
            a.bill_id,
            (effectiveAllocatedByBill.get(a.bill_id) ?? 0) + effective,
          );
        }
        const overdueCents = bills
          .filter(
            (b) =>
              (b.status === "issued" || b.status === "paid") &&
              b.due_date &&
              new Date(b.due_date) < new Date(),
          )
          .reduce(
            (sum, b) =>
              sum +
              Math.max(
                0,
                b.total_cents +
                  (adjustmentByBill.get(b.id) ?? 0) -
                  (creditByBill.get(b.id) ?? 0) -
                  Math.floor(effectiveAllocatedByBill.get(b.id) ?? 0),
              ),
            0,
          );

        const credits = yield* visitor.all(CreditWithRemainingRow, (k) =>
          k
            .selectFrom("app_public.credits as c")
            .select(["c.id", "c.expires_at", "c.source_payment_id"])
            .select(sql<number>`app_public.credit_remaining_cents(c.id)`.as("remaining_cents"))
            .where("c.payer_id", "=", payerId),
        );
        const unexpiredCredits = unexpiredCreditTotal(credits, new Date());

        const materializedCreditPaymentIds = new Set(
          credits.filter((c) => c.source_payment_id !== null).map((c) => c.source_payment_id),
        );
        const unallocatedPayments = payments.reduce(
          (sum, p) =>
            materializedCreditPaymentIds.has(p.id)
              ? sum
              : sum +
                Math.max(
                  0,
                  p.amount_cents -
                    (refundedByPayment.get(p.id) ?? 0) -
                    (allocationByPayment.get(p.id) ?? 0),
                ),
          0,
        );

        return {
          outstandingCents,
          creditBalanceCents: unexpiredCredits + Math.max(0, unallocatedPayments),
          overdueCents,
        };
      }),

      // Discount/Tax configuration operations

      createDiscount: Effect.fn("createDiscount")(function* (input: DiscountInput) {
        if (
          input.discountType === "percentage" &&
          (input.discountValue < 1 || input.discountValue > 100)
        ) {
          return yield* new ValidationError({
            message: "Percentage discount must be between 1 and 100",
          });
        }
        if (input.discountType === "fixed" && input.discountValue <= 0) {
          return yield* new ValidationError({ message: "Fixed discount amount must be positive" });
        }

        const discount = yield* Effect.gen(function* () {
          const userId = yield* visitor.one(
            UserIdRow,
            (k) =>
              k
                .selectFrom(k.selectNoFrom(() => sql<string>`app_public.current_user_id()`.as("uid")).as("t"))
                .select(sql<string>`t.uid`.as("user_id")),
          );

          return yield* visitor.one(
            DiscountColumns,
            (k) =>
              k
                .insertInto("app_public.discounts")
                .values({
                  payer_id: input.payerId,
                  label: input.label,
                  discount_type: input.discountType,
                  discount_value: input.discountValue,
                  applies_to: input.appliesTo,
                  effective_from: input.effectiveFrom,
                  effective_until: input.effectiveUntil ?? null,
                  created_by: userId.user_id,
                })
                .returningAll(),
          );
        });
        return discount;
      }),

      updateDiscount: Effect.fn("updateDiscount")(function* (
        discountId: string,
        input: Partial<DiscountInput>,
      ) {
        if (
          input.discountType === "percentage" &&
          input.discountValue !== undefined &&
          (input.discountValue < 1 || input.discountValue > 100)
        ) {
          return yield* new ValidationError({
            message: "Percentage discount must be between 1 and 100",
          });
        }
        if (
          input.discountType === "fixed" &&
          input.discountValue !== undefined &&
          input.discountValue <= 0
        ) {
          return yield* new ValidationError({ message: "Fixed discount amount must be positive" });
        }

        const updates: Record<string, unknown> = {};
        if (input.label !== undefined) updates.label = input.label;
        if (input.discountType !== undefined) updates.discount_type = input.discountType;
        if (input.discountValue !== undefined) updates.discount_value = input.discountValue;
        if (input.appliesTo !== undefined) updates.applies_to = input.appliesTo;
        if (input.effectiveFrom !== undefined) updates.effective_from = input.effectiveFrom;
        if (input.effectiveUntil !== undefined) updates.effective_until = input.effectiveUntil;
        if (input.isActive !== undefined) updates.is_active = input.isActive;

        const discount = yield* visitor.one(
          DiscountColumns,
          (k) =>
            k
              .updateTable("app_public.discounts")
              .set(updates)
              .where("id", "=", discountId)
              .returningAll(),
        );
        return discount;
      }),

      listPayerDiscounts: Effect.fn("listPayerDiscounts")(function* (payerId: string) {
        return yield* visitor.all(DiscountColumns, (k) =>
          k
            .selectFrom("app_public.discounts")
            .selectAll()
            .where("payer_id", "=", payerId)
            .orderBy("effective_from", "desc"),
        );
      }),

      createTaxRate: Effect.fn("createTaxRate")(function* (input: TaxRateInput) {
        if (
          !Number.isFinite(input.ratePercent) ||
          Math.round(input.ratePercent * 100) !== input.ratePercent * 100 ||
          input.ratePercent < 0 ||
          input.ratePercent > 30
        ) {
          return yield* new ValidationError({
            message: "Tax rate must be between 0 and 30 percent",
          });
        }

          const userId = yield* visitor.one(
            UserIdRow,
            (k) =>
              k
                .selectFrom(k.selectNoFrom(() => sql<string>`app_public.current_user_id()`.as("uid")).as("t"))
                .select(sql<string>`t.uid`.as("user_id")),
          );

          return yield* visitor.one(
            TaxRateColumns,
            (k) =>
              k
                .insertInto("app_public.tax_rates")
                .values({
                  label: input.label,
                  jurisdiction: input.jurisdiction,
                  rate_percent: input.ratePercent,
                  applies_to: input.appliesTo,
                  effective_from: input.effectiveFrom,
                  effective_until: input.effectiveUntil ?? null,
                  created_by: userId.user_id,
                })
                .returningAll(),
          );
      }),

      updateTaxRate: Effect.fn("updateTaxRate")(function* (
        taxRateId: string,
        input: Partial<TaxRateInput>,
      ) {
        if (
          input.ratePercent !== undefined &&
          (!Number.isFinite(input.ratePercent) ||
            Math.round(input.ratePercent * 100) !== input.ratePercent * 100 ||
            input.ratePercent < 0 ||
            input.ratePercent > 30)
        ) {
          return yield* new ValidationError({
            message: "Tax rate must be between 0 and 30 percent",
          });
        }

        const updates: Record<string, unknown> = {};
        if (input.label !== undefined) updates.label = input.label;
        if (input.jurisdiction !== undefined) updates.jurisdiction = input.jurisdiction;
        if (input.ratePercent !== undefined) updates.rate_percent = input.ratePercent;
        if (input.appliesTo !== undefined) updates.applies_to = input.appliesTo;
        if (input.effectiveFrom !== undefined) updates.effective_from = input.effectiveFrom;
        if (input.effectiveUntil !== undefined) updates.effective_until = input.effectiveUntil;

        const rate = yield* visitor.one(
          TaxRateColumns,
          (k) =>
            k
              .updateTable("app_public.tax_rates")
              .set(updates)
              .where("id", "=", taxRateId)
              .returningAll(),
        );
        return rate;
      }),

      listTaxRates: Effect.fn("listTaxRates")(function* () {
        return yield* visitor.all(TaxRateColumns, (k) =>
          k.selectFrom("app_public.tax_rates").selectAll().orderBy("effective_from", "desc"),
        );
      }),

      createTaxExemption: Effect.fn("createTaxExemption")(function* (input: TaxExemptionInput) {
        const userId = yield* visitor.one(
          UserIdRow,
          (k) =>
            k
              .selectFrom(
                k.selectNoFrom(() => sql<string>`app_public.current_user_id()`.as("uid")).as("t"),
              )
              .select(sql<string>`t.uid`.as("user_id")),
        );

        return yield* visitor.one(
          TaxExemptionColumns,
          (k) =>
            k
              .insertInto("app_public.tax_exemptions")
              .values({
                payer_id: input.payerId,
                tax_rate_id: input.taxRateId,
                exemption_reason: input.exemptionReason,
                effective_from: input.effectiveFrom,
                effective_until: input.effectiveUntil ?? null,
                created_by: userId.user_id,
              })
              .returningAll(),
        );
      }),

      listPayerTaxExemptions: Effect.fn("listPayerTaxExemptions")(function* (payerId: string) {
        return yield* visitor.all(TaxExemptionColumns, (k) =>
          k
            .selectFrom("app_public.tax_exemptions")
            .selectAll()
            .where("payer_id", "=", payerId)
            .orderBy("effective_from", "desc"),
        );
      }),

      listPayers: Effect.fn("listPayers")(function* () {
        // A payer is anyone who pays for a student, plus anyone who still holds
        // ledger rows after a family change moved their students elsewhere. Users
        // of other roles pay for their own lessons but are listed only once billed.
        const [payers, studentRows] = yield* Effect.all([
          visitor.all(
            PayerRow,
            (k) =>
              k
                .selectFrom("app_public.users as u")
                .select(["u.id", sql<string>`coalesce(u.name, u.username)`.as("name")])
                .where((eb) =>
                  eb.or([
                    eb(
                      "u.id",
                      "in",
                      eb
                        .selectFrom("app_public.student_payers as sp")
                        .innerJoin("app_public.users as s", "s.id", "sp.student_id")
                        .where("s.role", "=", "student")
                        .select("sp.payer_id"),
                    ),
                    eb("u.id", "in", eb.selectFrom("app_public.bills").select("payer_id")),
                    eb("u.id", "in", eb.selectFrom("app_public.payments").select("payer_id")),
                    eb("u.id", "in", eb.selectFrom("app_public.credits").select("payer_id")),
                  ]),
                )
                .orderBy("name"),
          ),
          visitor.all(
            StudentPayerRow,
            (k) =>
              k
                .selectFrom("app_public.student_payers as sp")
                .innerJoin("app_public.users as u", "u.id", "sp.student_id")
                .where("u.role", "=", "student")
                .select([
                  "sp.payer_id",
                  "u.id",
                  sql<string>`coalesce(u.name, u.username)`.as("name"),
                ])
                .orderBy("name"),
          ),
        ]);

        const studentsByPayer = new Map<string, Array<{ id: string; name: string }>>();
        for (const { payer_id, id, name } of studentRows) {
          if (payer_id === null) continue;
          const arr = studentsByPayer.get(payer_id);
          if (arr) arr.push({ id, name });
          else studentsByPayer.set(payer_id, [{ id, name }]);
        }

        const [allBills, allPayments, allCredits] = yield* Effect.all([
          visitor.all(BillColumns, (k) => k.selectFrom("app_public.bills").selectAll()),
          visitor.all(PaymentColumns, (k) => k.selectFrom("app_public.payments").selectAll()),
          visitor.all(PayerCreditRemainingRow, (k) =>
            k
              .selectFrom("app_public.credits")
              .select(["payer_id", "amount_cents", "source_payment_id", "expires_at"])
              .select(sql<number>`app_public.credit_remaining_cents(id)`.as("remaining_cents")),
          ),
        ]);

        const payMap = new Map<string, Array<(typeof allPayments)[number]>>();
        for (const p of allPayments) {
          const arr = payMap.get(p.payer_id);
          if (arr) arr.push(p);
          else payMap.set(p.payer_id, [p]);
        }

        const billMap = new Map<string, Array<(typeof allBills)[number]>>();
        for (const b of allBills) {
          const arr = billMap.get(b.payer_id);
          if (arr) arr.push(b);
          else billMap.set(b.payer_id, [b]);
        }

        const creditMap = new Map<string, Array<(typeof allCredits)[number]>>();
        for (const c of allCredits) {
          const arr = creditMap.get(c.payer_id);
          if (arr) arr.push(c);
          else creditMap.set(c.payer_id, [c]);
        }

        const allPaymentIds = allPayments.map((p) => p.id);
        let allocSumByPayment: Map<string, number> | undefined;
        if (allPaymentIds.length > 0) {
          const allocRows = yield* visitor.all(AllocByPaymentRow, (k) =>
            k
              .selectFrom("app_public.payment_allocations")
              .select(["payment_id", "amount_cents"])
              .where("payment_id", "in", allPaymentIds),
          );
          allocSumByPayment = new Map();
          for (const a of allocRows) {
            allocSumByPayment.set(
              a.payment_id,
              (allocSumByPayment.get(a.payment_id) ?? 0) + a.amount_cents,
            );
          }
        }

        const unpaidAllocByBill = new Map<string, number>();
        if (allPaymentIds.length > 0) {
          const billPaidRows = yield* visitor.all(AllocByBillRow, (k) =>
            k
              .selectFrom("app_public.payment_allocations")
              .select(["bill_id", "amount_cents"])
              .where("payment_id", "in", allPaymentIds),
          );
          for (const a of billPaidRows) {
            unpaidAllocByBill.set(
              a.bill_id,
              (unpaidAllocByBill.get(a.bill_id) ?? 0) + a.amount_cents,
            );
          }
        }

        const summaries: Array<{
          payer_id: string;
          payer_name: string;
          students: Array<{ id: string; name: string }>;
          bill_count: number;
          total_billed_cents: number;
          total_paid_cents: number;
          outstanding_cents: number;
          overdue_cents: number;
          credit_balance_cents: number;
        }> = [];

        for (const payer of payers) {
          const payerBills = billMap.get(payer.id) ?? [];
          const payerPayments = payMap.get(payer.id) ?? [];
          const payerCredits = creditMap.get(payer.id) ?? [];

          const issuedBills = payerBills.filter(
            (b) => b.status === "issued" || b.status === "paid",
          );
          const totalBilledCents = issuedBills.reduce((s, b) => s + b.total_cents, 0);

          let totalPaidCents = 0;
          for (const p of payerPayments) {
            const allocTotal = allocSumByPayment?.get(p.id) ?? 0;
            totalPaidCents += allocTotal;
          }

          const outstandingCents = Math.max(0, totalBilledCents - totalPaidCents);

          const now = new Date();
          const overdueBills = issuedBills.filter(
            (b) => b.status === "issued" && b.due_date && new Date(b.due_date) < now,
          );
          const overdueTotal = overdueBills.reduce((s, b) => s + b.total_cents, 0);
          let overduePaid = 0;
          for (const b of overdueBills) {
            overduePaid += unpaidAllocByBill.get(b.id) ?? 0;
          }
          const overdueCents = Math.max(0, overdueTotal - overduePaid);

          const activeCredits = unexpiredCreditTotal(payerCredits, now);

          const payTotal = payerPayments.reduce((s, p) => s + p.amount_cents, 0);
          const materializedCreditTotal = payerCredits
            .filter((c) => c.source_payment_id !== null)
            .reduce((s, c) => s + c.amount_cents, 0);
          const unallocatedPayments = payTotal - totalPaidCents - materializedCreditTotal;
          summaries.push({
            payer_id: payer.id,
            payer_name: payer.name,
            students: studentsByPayer.get(payer.id) ?? [],
            bill_count: issuedBills.length,
            total_billed_cents: totalBilledCents,
            total_paid_cents: totalPaidCents,
            outstanding_cents: outstandingCents,
            overdue_cents: overdueCents,
            credit_balance_cents: activeCredits + Math.max(0, unallocatedPayments),
          });
        }

        return summaries;
      }),

      getPayerBillingDetail: Effect.fn("getPayerBillingDetail")(function* (payerId: string) {
        const payer = yield* Effect.fromOption(
          yield* visitor.maybe(
            PayerRow,
            (k) =>
              k
                .selectFrom("app_public.users")
                .select(["id", sql<string>`coalesce(name, username)`.as("name")])
                .where("id", "=", payerId),
          ),
          () => new NotFound({ message: "Payer not found" }),
        );

        const [bills, payments, credits] = yield* Effect.all([
          visitor.all(BillColumns, (k) =>
            k
              .selectFrom("app_public.bills")
              .selectAll()
              .where("payer_id", "=", payerId)
              .orderBy("created_at", "desc"),
          ),
          visitor.all(PaymentColumns, (k) =>
            k
              .selectFrom("app_public.payments")
              .selectAll()
              .where("payer_id", "=", payerId)
              .orderBy("received_at", "desc"),
          ),
          visitor.all(CreditColumns, (k) =>
            k
              .selectFrom("app_public.credits")
              .selectAll()
              .where("payer_id", "=", payerId)
              .orderBy("created_at", "desc"),
          ),
        ]);
        const creditRemaining = yield* visitor.all(CreditWithRemainingRow, (k) =>
          k
            .selectFrom("app_public.credits as c")
            .select(["c.id", "c.expires_at", "c.source_payment_id"])
            .select(sql<number>`app_public.credit_remaining_cents(c.id)`.as("remaining_cents"))
            .where("c.payer_id", "=", payerId),
        );

        const issuedBills = bills.filter((b) => b.status === "issued" || b.status === "paid");
        const grossOutstandingCents = issuedBills.reduce((s, b) => s + b.total_cents, 0);

        const paymentIds = payments.map((p) => p.id);
        let totalAllocatedCents = 0;
        if (paymentIds.length > 0) {
          const allocResult = yield* visitor.one(TotalSumRow, (k) =>
            k
              .selectFrom("app_public.payment_allocations")
              .select(sql<number>`COALESCE(SUM(amount_cents), 0)`.as("total"))
              .where("payment_id", "in", paymentIds),
          );
          totalAllocatedCents = Number(allocResult.total);
        }

        const outstandingCents = Math.max(0, grossOutstandingCents - totalAllocatedCents);

        const now = new Date();
        const overdueBills = issuedBills.filter(
          (b) => b.status === "issued" && b.due_date && new Date(b.due_date) < now,
        );
        const overdueCents = overdueBills.reduce((s, b) => s + b.total_cents, 0);

        let refundTotal = 0;
        if (paymentIds.length > 0) {
          const refundResult = yield* visitor.one(TotalSumRow, (k) =>
            k
              .selectFrom("app_public.refunds")
              .select(sql<number>`COALESCE(SUM(amount_cents), 0)`.as("total"))
              .where("payment_id", "in", paymentIds),
          );
          refundTotal = Number(refundResult.total);
        }

        const activeCredits = unexpiredCreditTotal(creditRemaining, now);
        const payTotal = payments.reduce((s, p) => s + p.amount_cents, 0);
        const paymentsNet = payTotal - refundTotal;
        const materializedCreditTotal = credits
          .filter((c) => c.source_payment_id !== null)
          .reduce((s, c) => s + c.amount_cents, 0);
        const unallocatedPayments = paymentsNet - totalAllocatedCents - materializedCreditTotal;

        return {
          payer_id: payer.id,
          payer_name: payer.name,
          balance: {
            outstanding_cents: outstandingCents,
            overdue_cents: overdueCents,
            credit_balance_cents: activeCredits + Math.max(0, unallocatedPayments),
          },
          bills,
          payments,
          credits,
        };
      }),
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

/**
 * The sums that move a bill's balance, for a query that aliases bills as `b`.
 * Outstanding = total_cents + adjustments - credits - payments.
 */
const billBalanceColumns = [
  sql<number>`coalesce((select sum(amount_cents) from app_public.bill_adjustments where bill_id = b.id), 0)`.as(
    "adjustments",
  ),
  sql<number>`coalesce((select sum(amount_cents) from app_public.credit_applications where bill_id = b.id), 0)`.as(
    "credits",
  ),
  sql<number>`coalesce((select sum(amount_cents) from app_public.payment_allocations where bill_id = b.id), 0)`.as(
    "payments",
  ),
];


const MonthlyRawResultRow = Schema.Struct({
  result: Schema.Unknown,
});

const MonthlyBillingResult = Schema.Struct({
  bills_created: Schema.Finite,
  bills_skipped: Schema.Finite,
  errors: Schema.Finite,
});

const CreateBillResult = Schema.Struct({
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
  discount_details: Schema.Unknown,
  tax_details: Schema.Unknown,
  notes: Schema.NullOr(Schema.String),
  created_at: Schema.Date,
  updated_at: Schema.Date,
  issued_at: Schema.NullOr(Schema.Date),
  paid_at: Schema.NullOr(Schema.Date),
  cancelled_at: Schema.NullOr(Schema.Date),
  voided_at: Schema.NullOr(Schema.Date),
});

const PayerOpenBillRow = Schema.Struct({
  id: Schema.String,
  total_cents: Schema.Finite,
  due_date: Schema.NullOr(Schema.String),
  status: Schema.String,
  adjustments: Schema.Finite,
  credits: Schema.Finite,
  payments: Schema.Finite,
});

const BillCheckColumns = Schema.Struct({
  payer_id: Schema.String,
  status: Schema.String,
  total_cents: Schema.Finite,
  adjustments: Schema.Finite,
  credits: Schema.Finite,
  payments: Schema.Finite,
});

const BillOutstandingColumns = Schema.Struct({
  total_cents: Schema.Finite,
  status: Schema.String,
  adjustments: Schema.Finite,
  credits: Schema.Finite,
  payments: Schema.Finite,
});

const PaymentNumberRow = Schema.Struct({
  n: Schema.Finite,
});

const RemainingRow = Schema.Struct({
  remaining: Schema.Finite,
});

const TotalSumRow = Schema.Struct({
  total: Schema.Finite,
});

const UserIdRow = Schema.Struct({
  user_id: Schema.String,
});

export const CreditApplicationRow = Schema.Struct({
  id: Schema.String,
  credit_id: Schema.String,
  bill_id: Schema.String,
  amount_cents: Schema.Finite,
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

const RefundSumRow = Schema.Struct({
  total_refunded: Schema.Finite,
});

const CreditWithRemainingRow = Schema.Struct({
  id: Schema.String,
  expires_at: Schema.NullOr(Schema.Date),
  source_payment_id: Schema.NullOr(Schema.String),
  /** What bills and deposits have not used (app_public.credit_remaining_cents). */
  remaining_cents: Schema.Finite,
});

/** What each payer's credits hold, for the payer summaries: the stored columns the sums need, plus credit_remaining_cents. */
const PayerCreditRemainingRow = Schema.Struct({
  payer_id: Schema.String,
  amount_cents: Schema.Finite,
  source_payment_id: Schema.NullOr(Schema.String),
  expires_at: Schema.NullOr(Schema.Date),
  remaining_cents: Schema.Finite,
});

/** What a payer's credits hold: each at app_public.credit_remaining_cents, expired credits at nothing. */
const unexpiredCreditTotal = (
  credits: ReadonlyArray<{ expires_at: Date | null; remaining_cents: number }>,
  now: Date,
): number =>
  credits.reduce(
    (sum, c) =>
      sum + (c.expires_at && new Date(c.expires_at) <= now ? 0 : Math.max(0, c.remaining_cents)),
    0,
  );

const PayerRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
});

const StudentPayerRow = Schema.Struct({
  payer_id: Schema.NullOr(Schema.String),
  id: Schema.String,
  name: Schema.String,
});

export const BillColumns = Schema.Struct({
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
  discount_details: Schema.Unknown,
  tax_details: Schema.Unknown,
  notes: Schema.NullOr(Schema.String),
  created_at: Schema.Date,
  updated_at: Schema.Date,
  issued_at: Schema.NullOr(Schema.Date),
  paid_at: Schema.NullOr(Schema.Date),
  cancelled_at: Schema.NullOr(Schema.Date),
  voided_at: Schema.NullOr(Schema.Date),
});

const LessonBillColumns = Schema.Struct({
  bill_id: Schema.String,
  bill_number: Schema.Finite,
  status: Schema.Literals(["cancelled", "draft", "issued", "paid", "void"]),
  total_cents: Schema.Finite,
  payer_id: Schema.String,
  payer_name: Schema.String,
  lesson_id: Schema.String,
  scheduled_at: Schema.Date,
  student_id: Schema.String,
  student_name: Schema.String,
  adjustments: Schema.Finite,
  credits: Schema.Finite,
  payments: Schema.Finite,
});

export const BillLineItemColumns = Schema.Struct({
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

export const PaymentColumns = Schema.Struct({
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

export const CreditColumns = Schema.Struct({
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

export const RefundColumns = Schema.Struct({
  id: Schema.String,
  payment_id: Schema.String,
  amount_cents: Schema.Finite,
  reason: Schema.String,
  created_by: Schema.String,
  refunded_at: Schema.Date,
  notes: Schema.NullOr(Schema.String),
  reversal_reason: Schema.NullOr(Schema.String),
  reversed_at: Schema.NullOr(Schema.Date),
  reversed_by: Schema.NullOr(Schema.String),
  created_at: Schema.Date,
});

export const DiscountColumns = Schema.Struct({
  id: Schema.String,
  payer_id: Schema.String,
  label: Schema.String,
  discount_type: Schema.String,
  discount_value: Schema.Finite,
  applies_to: Schema.String,
  effective_from: Schema.String,
  effective_until: Schema.NullOr(Schema.String),
  is_active: Schema.Boolean,
  created_by: Schema.String,
  created_at: Schema.Date,
  updated_at: Schema.Date,
});

export const TaxRateColumns = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  jurisdiction: Schema.String,
  rate_percent: Schema.String,
  applies_to: Schema.String,
  effective_from: Schema.String,
  effective_until: Schema.NullOr(Schema.String),
  is_active: Schema.Boolean,
  created_by: Schema.String,
  created_at: Schema.Date,
  updated_at: Schema.Date,
});

const TaxExemptionColumns = Schema.Struct({
  id: Schema.String,
  payer_id: Schema.String,
  tax_rate_id: Schema.String,
  exemption_reason: Schema.String,
  effective_from: Schema.String,
  effective_until: Schema.NullOr(Schema.String),
  created_by: Schema.String,
  created_at: Schema.Date,
});

// Partial row schemas for getPayerBalance queries:
const PayerBillSummaryRow = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  total_cents: Schema.Finite,
  due_date: Schema.NullOr(Schema.String),
});

const PaymentAmountRow = Schema.Struct({
  id: Schema.String,
  amount_cents: Schema.Finite,
});

const AllocByPaymentRow = Schema.Struct({
  payment_id: Schema.String,
  amount_cents: Schema.Finite,
});

const AllocByBillRow = Schema.Struct({
  bill_id: Schema.String,
  amount_cents: Schema.Finite,
});

const AllocationRow = Schema.Struct({
  payment_id: Schema.String,
  bill_id: Schema.String,
  amount_cents: Schema.Finite,
});

const RefundRow = Schema.Struct({
  payment_id: Schema.String,
  amount_cents: Schema.Finite,
});

const AdjustmentAmountRow = Schema.Struct({
  bill_id: Schema.String,
  amount_cents: Schema.Finite,
});

const CreditApplicationAmountRow = Schema.Struct({
  bill_id: Schema.String,
  amount_cents: Schema.Finite,
});
