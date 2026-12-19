import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Effect } from "effect";
import { withAuthContext } from "../visitor.js";
import { Contract } from "../../shared/httpApi.js";
import { CurrentSession } from "../../shared/api/guards.js";
import { MyBill, MyPayment, type Bill, type Payment, type Credit } from "../../shared/schemas.js";
import { MyBills } from "../services/myBills.js";
import { PaymentHandles } from "../services/paymentHandles.js";
import { Stripe } from "../services/stripe.js";
import { userCan } from "../../app/lib/capabilities.js";
import { Forbidden } from "@danielfgray/stompbox/http";
import type { Schema } from "effect";
import { BillRow, CreditRow, PaymentRow } from "../services/myBills.js";

function serializeBill(bill: Schema.Schema.Type<typeof BillRow>): Bill {
  return {
    id: bill.id,
    payer_id: bill.payer_id,
    bill_number: bill.bill_number,
    status: bill.status,
    billing_period_start: bill.billing_period_start,
    billing_period_end: bill.billing_period_end,
    due_date: bill.due_date,
    subtotal_cents: bill.subtotal_cents,
    discount_cents: bill.discount_cents,
    tax_cents: bill.tax_cents,
    total_cents: bill.total_cents,
    notes: bill.notes,
    created_at: bill.created_at,
    updated_at: bill.updated_at,
    issued_at: bill.issued_at,
    paid_at: bill.paid_at,
    cancelled_at: bill.cancelled_at,
    voided_at: bill.voided_at,
  };
}

function serializeMyBill(bill: Schema.Schema.Type<typeof BillRow>): MyBill {
  const { notes: _notes, ...publicBill } = serializeBill(bill);
  return publicBill;
}

function serializePayment(p: Schema.Schema.Type<typeof PaymentRow>): Payment {
  return {
    id: p.id,
    payer_id: p.payer_id,
    payment_number: p.payment_number,
    amount_cents: p.amount_cents,
    method: p.method,
    reference: p.reference,
    received_at: p.received_at,
    notes: p.notes,
    created_at: p.created_at,
    updated_at: p.updated_at,
  };
}

function serializeMyPayment(p: Schema.Schema.Type<typeof PaymentRow>): MyPayment {
  const { notes: _notes, ...publicPayment } = serializePayment(p);
  return publicPayment;
}

function serializeCredit(c: Schema.Schema.Type<typeof CreditRow>): Credit {
  return {
    id: c.id,
    payer_id: c.payer_id,
    student_id: c.student_id,
    amount_cents: c.amount_cents,
    reason: c.reason,
    expires_at: c.expires_at,
    consumed_at: c.consumed_at,
    created_at: c.created_at,
  };
}

export const MyBillsApiGroupLive = HttpApiBuilder.group(Contract, "myBills", (handlers) =>
  handlers
    .handle(
      "overview",
      Effect.fnUntraced(function* () {
        const auth = yield* CurrentSession;
        if (auth.user.role === "teacher") {
          return yield* new Forbidden({ message: "Forbidden", reason: "access_denied" });
        }
        const raw = yield* MyBills.use((myBillsService) =>
          myBillsService.overview().pipe(withAuthContext(auth.session.id)),
        );
        return {
          ...raw,
          open_bills: raw.open_bills.map(serializeMyBill),
          overdue_bills: raw.overdue_bills.map(serializeMyBill),
          recent_payments: raw.recent_payments.map(serializeMyPayment),
          credits: raw.credits.map(serializeCredit),
        };
      }),
    )
    .handle(
      "bills",
      Effect.fnUntraced(function* () {
        const auth = yield* CurrentSession;
        if (auth.user.role === "teacher") {
          return yield* new Forbidden({ message: "Forbidden", reason: "access_denied" });
        }
        const bills = yield* MyBills.use((myBillsService) =>
          myBillsService.bills().pipe(withAuthContext(auth.session.id)),
        );
        return bills.map(serializeMyBill);
      }),
    )
    .handle(
      "billDetail",
      Effect.fnUntraced(function* ({ params }) {
        const auth = yield* CurrentSession;
        if (auth.user.role === "teacher") {
          return yield* new Forbidden({ message: "Forbidden", reason: "access_denied" });
        }
        const result = yield* MyBills.use((myBillsService) =>
          myBillsService.billDetail(params.id).pipe(withAuthContext(auth.session.id)),
        );
        result.lineItems = result.lineItems ?? [];
        result.adjustments = result.adjustments ?? [];
        result.creditApplications = result.creditApplications ?? [];
        return {
          ...serializeMyBill(result),
          line_items: result.lineItems,
          adjustments: result.adjustments.map((adj) => ({
            id: adj.id,
            bill_id: adj.bill_id,
            amount_cents: adj.amount_cents,
            created_at: adj.created_at,
          })),
          credit_applications: result.creditApplications,
          outstanding_cents: result.outstandingCents,
          payment_handles: yield* PaymentHandles.use((handles) => handles.get()),
        };
      }),
    )
    .handle(
      "payBill",
      Effect.fnUntraced(function* ({ params, payload }) {
        const auth = yield* CurrentSession;
        if (!userCan(auth.user, "payBills")) {
          return yield* new Forbidden({ message: "Forbidden", reason: "access_denied" });
        }
        const bill = yield* MyBills.use((myBillsService) =>
          myBillsService
            .payableBill(params.id, payload.amount_cents)
            .pipe(withAuthContext(auth.session.id)),
        );
        // Stripe is called after the visitor transaction ends: no HTTP call runs inside it.
        const session = yield* Stripe.use((stripe) =>
          stripe.createBillCheckout({
            billId: bill.id,
            billNumber: bill.billNumber,
            payerId: bill.payerId,
            amountCents: payload.amount_cents,
          }),
        );
        return { url: session.url };
      }),
    )
    .handle(
      "payments",
      Effect.fnUntraced(function* () {
        const auth = yield* CurrentSession;
        if (auth.user.role === "teacher") {
          return yield* new Forbidden({ message: "Forbidden", reason: "access_denied" });
        }
        const payments = yield* MyBills.use((myBillsService) =>
          myBillsService.payments().pipe(withAuthContext(auth.session.id)),
        );
        return payments.map(serializeMyPayment);
      }),
    )
    .handle(
      "paymentDetail",
      Effect.fnUntraced(function* ({ params }) {
        const auth = yield* CurrentSession;
        if (auth.user.role === "teacher") {
          return yield* new Forbidden({ message: "Forbidden", reason: "access_denied" });
        }
        const result = yield* MyBills.use((myBillsService) =>
          myBillsService.paymentDetail(params.id).pipe(withAuthContext(auth.session.id)),
        );
        return {
          ...serializeMyPayment(result),
          allocations: result.allocations ?? [],
        };
      }),
    )
    .handle(
      "credits",
      Effect.fnUntraced(function* () {
        const auth = yield* CurrentSession;
        if (auth.user.role === "teacher") {
          return yield* new Forbidden({ message: "Forbidden", reason: "access_denied" });
        }
        const credits = yield* MyBills.use((myBillsService) =>
          myBillsService.credits().pipe(withAuthContext(auth.session.id)),
        );
        return credits.map(serializeCredit);
      }),
    )
    .handle(
      "billPdf",
      Effect.fnUntraced(function* ({ params }) {
        const auth = yield* CurrentSession;
        if (auth.user.role === "teacher") {
          return yield* new Forbidden({ message: "Forbidden", reason: "access_denied" });
        }
        const buffer = yield* MyBills.use((myBillsService) =>
          myBillsService.billPdf(params.id).pipe(withAuthContext(auth.session.id)),
        );
        return HttpServerResponse.fromWeb(
          new Response(new Uint8Array(buffer), {
            headers: {
              "Content-Type": "application/pdf",
              "Content-Disposition": `inline; filename="bill-${params.id}.pdf"`,
            },
          }),
        );
      }),
    )
    .handle(
      "paymentReceipt",
      Effect.fnUntraced(function* ({ params }) {
        const auth = yield* CurrentSession;
        if (auth.user.role === "teacher") {
          return yield* new Forbidden({ message: "Forbidden", reason: "access_denied" });
        }
        const buffer = yield* MyBills.use((myBillsService) =>
          myBillsService.paymentReceipt(params.id).pipe(withAuthContext(auth.session.id)),
        );
        return HttpServerResponse.fromWeb(
          new Response(new Uint8Array(buffer), {
            headers: {
              "Content-Type": "application/pdf",
              "Content-Disposition": `inline; filename="receipt-${params.id}.pdf"`,
            },
          }),
        );
      }),
    ),
);
