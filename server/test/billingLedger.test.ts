import { runPlatform } from "./framework.js";
import { it, expect, describe, beforeAll, afterAll } from "@effect/vitest";
import * as FileSystem from "effect/FileSystem";
import { Effect, Schema, Layer } from "effect";
import pg from "pg";
import { databaseLayer } from "../databaseLayer.js";
import { ownerDb } from "@danielfgray/stompbox/visitor";
import type { DB } from "../../generated/db.js";

/** The test's owner queries, on the pool the service layer provides. */
const owner = ownerDb<DB>();

const BillIdRow = Schema.Struct({ id: Schema.String });
const AuditRow = Schema.Struct({
  action: Schema.String,
  actor_id: Schema.NullOr(Schema.String),
  old_values: Schema.NullOr(Schema.Unknown),
  new_values: Schema.NullOr(Schema.Unknown),
});
const CreditRow = Schema.Struct({
  amount_cents: Schema.Finite,
  source_payment_id: Schema.NullOr(Schema.String),
});
const AllocationRow = Schema.Struct({
  bill_id: Schema.NullOr(Schema.String),
  amount_cents: Schema.Finite,
});
import { BillingLedger } from "../services/billingLedger.js";
import { BUSINESS_TIME_ZONE } from "../../shared/dateRanges.js";
import * as Tracer from "effect/Tracer";
import * as Statement from "effect/sql/Statement";
import { withAuthContext } from "../visitor.js";

const billingLedgerTestLayer = Layer.mergeAll(BillingLedger.layer, databaseLayer);

let testDb: pg.Pool;
let adminSessionId: string;
let payerId: string;
let creditPayerId: string;
let allocationPayerId: string;
let otherPayerId: string;
let listPayerIds: [string, string, string];
let studentId: string;
let adminId: string;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing env: ${name}`);
  return value;
}

function forceIpv4(urlString: string): string {
  const url = new URL(urlString);
  if (url.hostname === "localhost" || url.hostname === "::1") url.hostname = "127.0.0.1";
  return url.toString();
}

describe("Billing ledger foundation", () => {
  beforeAll(async () => {
    const dbUrl = forceIpv4(requiredEnv("DATABASE_URL"));

    await runPlatform(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory("generated", { recursive: true });
      }),
    );

    testDb = new pg.Pool({ connectionString: dbUrl });

    // Create users
    const makeUser = async (username: string, name: string, email: string, role: string) => {
      const result = await testDb.query(
        `select * from app_private.really_create_user($1::citext, $2, null, true, $3::citext, $4)`,
        [username, name, email, `${username}123`],
      );
      await testDb.query(`update app_public.users set role = $1 where id = $2`, [
        role,
        result.rows[0].id,
      ]);
      return result.rows[0].id;
    };

    adminId = await makeUser("ledger_admin", "Ledger Admin", "ledger-admin@test.com", "admin");
    const parentId = await makeUser(
      "ledger_parent",
      "Ledger Parent",
      "ledger-parent@test.com",
      "parent",
    );
    studentId = await makeUser(
      "ledger_student",
      "Ledger Student",
      "ledger-student@test.com",
      "student",
    );

    payerId = parentId;
    // Payers with ledgers of their own, so balance assertions see only their rows.
    creditPayerId = await makeUser(
      "ledger_credit_payer",
      "Ledger Credit Payer",
      "ledger-credit-payer@test.com",
      "parent",
    );
    allocationPayerId = await makeUser(
      "ledger_allocation_payer",
      "Ledger Allocation Payer",
      "ledger-allocation-payer@test.com",
      "parent",
    );
    otherPayerId = await makeUser(
      "ledger_other_payer",
      "Ledger Other Payer",
      "ledger-other-payer@test.com",
      "parent",
    );

    const listPayer = (n: number) =>
      makeUser(`ledger_list_${n}`, `Ledger List ${n}`, `ledger-list-${n}@test.com`, "parent");
    listPayerIds = [await listPayer(1), await listPayer(2), await listPayer(3)];

    const familyResult = await testDb.query(
      `insert into app_public.families (slug, name) values ($1, $2) returning id`,
      ["ledger-family", "Ledger Family"],
    );
    const familyId = familyResult.rows[0].id;

    await testDb.query(
      `insert into app_public.family_memberships (family_id, user_id, is_owner, is_billing_contact)
       values ($1, $2, true, true), ($1, $3, false, false)`,
      [familyId, parentId, studentId],
    );

    // Create sessions
    const createSession = async (userId: string) => {
      const result = await testDb.query(
        `insert into app_private.sessions (user_id) values ($1) returning id`,
        [userId],
      );
      return result.rows[0].id;
    };

    adminSessionId = await createSession(adminId);
  }, 120_000);

  afterAll(async () => {
    await testDb?.end();
  }, 30_000);

  it.layer(billingLedgerTestLayer)("Effect-native ledger service coverage", (effectIt) => {
    effectIt.effect("rolls back composed service calls when the caller fails", () =>
      Effect.gen(function* () {
        const svc = yield* BillingLedger;
        const result = yield* Effect.gen(function* () {
          const bill = yield* svc.createBill({
            payerId,
            billingPeriodStart: "2026-08-01",
            billingPeriodEnd: "2026-08-31",
            lineItems: [
              {
                studentId,
                lineType: "lesson",
                description: "Caller rollback",
                quantity: 1,
                unitPriceCents: 4500,
                amountCents: 4500,
              },
            ],
          });
          const issued = yield* svc.issueBill(bill.id);
          expect(issued.status).toBe("issued");
          return yield* Effect.fail({ billId: bill.id });
        }).pipe(withAuthContext(adminSessionId), Effect.flip);
        if (!("billId" in result)) {
          return yield* Effect.fail(result);
        }
        const bills = yield* owner.all(BillIdRow, (k) =>
          k.selectFrom("app_public.bills").select("id").where("id", "=", result.billId),
        );
        const audit = yield* owner.all(AuditRow, (k) =>
          k
            .selectFrom("app_public.financial_audit_events")
            .selectAll()
            .where("record_id", "=", result.billId),
        );
        expect(bills).toEqual([]);
        expect(audit).toEqual([]);
      }),
    );

    effectIt.effect("lists each payer's own balance with a fixed number of statements", () =>
      Effect.gen(function* () {
        const svc = yield* BillingLedger;
        const [refunded, credited, third] = listPayerIds;
        const issue = (billPayerId: string, amountCents: number, dueDate: string) =>
          Effect.gen(function* () {
            const bill = yield* svc.createBill({
              payerId: billPayerId,
              billingPeriodStart: "2026-10-01",
              billingPeriodEnd: "2026-10-31",
              dueDate,
              lineItems: [
                {
                  studentId,
                  lineType: "lesson",
                  description: "Listed",
                  quantity: 1,
                  unitPriceCents: amountCents,
                  amountCents,
                },
              ],
            });
            yield* svc.issueBill(bill.id);
            return bill.id;
          });
        const list = Effect.gen(function* () {
          let statements = 0;
          const tracer = yield* Tracer.Tracer;
          const summaries = yield* svc.listPayers().pipe(
            Effect.provideService(Statement.SpanNameGenerator, () => "sql.execute"),
            Effect.withTracer(
              Tracer.make({
                span: (options) => {
                  if (options.name === "sql.execute") statements += 1;
                  return tracer.span(options);
                },
              }),
            ),
            withAuthContext(adminSessionId),
          );
          return { statements, summaries };
        });

        const today = new Intl.DateTimeFormat("en-CA", { timeZone: BUSINESS_TIME_ZONE }).format(
          new Date(),
        );

        yield* Effect.gen(function* () {
          const overdueBill = yield* issue(refunded, 10000, "2020-01-31");
          const payment = yield* svc.recordPayment({
            payerId: refunded,
            amountCents: 4000,
            method: "cash",
            allocations: [{ billId: overdueBill, amountCents: 4000 }],
          });
          yield* svc.processRefund({ paymentId: payment.id, amountCents: 1000, reason: "Refund" });

          // Due today in the business zone: still payable, so not overdue.
          const openBill = yield* issue(credited, 3000, today);
          yield* svc.createAdjustment({ billId: openBill, amountCents: -200, reason: "Discount" });
          const credit = yield* svc.issueCredit({
            payerId: credited,
            amountCents: 500,
            reason: "Goodwill",
          });
          yield* svc.applyCredit({ creditId: credit.id, billId: openBill, amountCents: 100 });
        }).pipe(withAuthContext(adminSessionId));
        const two = yield* list;

        const summaryOf = (id: string) => two.summaries.find((s) => s.payer_id === id);
        expect(summaryOf(refunded)).toMatchObject({
          bill_count: 1,
          total_billed_cents: 10000,
          total_paid_cents: 4000,
          outstanding_cents: 7000,
          overdue_cents: 7000,
          credit_balance_cents: 0,
        });
        expect(summaryOf(credited)).toMatchObject({
          bill_count: 1,
          total_billed_cents: 3000,
          total_paid_cents: 0,
          // 3000 - 200 adjustment - 100 applied credit; 500 - 100 credit remains.
          outstanding_cents: 2700,
          overdue_cents: 0,
          credit_balance_cents: 400,
        });

        const detailOf = (id: string) =>
          svc.getPayerBillingDetail(id).pipe(withAuthContext(adminSessionId));
        expect((yield* detailOf(refunded)).balance.overdue_cents).toBe(10000);
        expect((yield* detailOf(credited)).balance.overdue_cents).toBe(0);

        yield* issue(third, 1000, "2099-01-31").pipe(withAuthContext(adminSessionId));
        const three = yield* list;
        // Other test files add payers to this database, so assert the new one, not the length.
        expect(two.summaries.map((s) => s.payer_id)).not.toContain(third);
        expect(three.summaries.map((s) => s.payer_id)).toContain(third);
        expect(three.statements).toBeGreaterThan(0);
        expect(three.statements).toBe(two.statements);
      }),
    );

    effectIt.effect("materializes payment excess as one credit", () =>
      Effect.gen(function* () {
        const svc = yield* BillingLedger;
        const bill = yield* svc
          .createBill({
            payerId: creditPayerId,
            billingPeriodStart: "2027-01-01",
            billingPeriodEnd: "2027-01-31",
            lineItems: [
              {
                studentId,
                lineType: "lesson",
                description: "January lesson",
                quantity: 1,
                unitPriceCents: 5000,
                amountCents: 5000,
              },
            ],
          })
          .pipe(withAuthContext(adminSessionId));
        yield* svc.issueBill(bill.id).pipe(withAuthContext(adminSessionId));
        const payment = yield* svc
          .recordPayment({
            payerId: creditPayerId,
            amountCents: 7000,
            method: "cash",
            allocations: [],
          })
          .pipe(withAuthContext(adminSessionId));
        const credit = yield* owner.one(CreditRow, (k) =>
          k
            .selectFrom("app_public.credits")
            .select(["amount_cents", "source_payment_id"])
            .where("source_payment_id", "=", payment.id),
        );
        expect(credit).toEqual({
          amount_cents: 2000,
          source_payment_id: payment.id,
        });
        const balance = yield* svc
          .getPayerBalance(creditPayerId)
          .pipe(withAuthContext(adminSessionId));
        expect(balance.creditBalanceCents).toBe(2000);
      }),
    );

    effectIt.effect("payer summaries count a partly spent credit at its remaining", () =>
      Effect.gen(function* () {
        const svc = yield* BillingLedger;
        const bill = yield* svc
          .createBill({
            payerId: otherPayerId,
            billingPeriodStart: "2026-12-01",
            billingPeriodEnd: "2026-12-31",
            lineItems: [
              {
                studentId,
                lineType: "lesson",
                description: "Partial credit",
                quantity: 1,
                unitPriceCents: 5000,
                amountCents: 5000,
              },
            ],
          })
          .pipe(withAuthContext(adminSessionId));
        yield* svc.issueBill(bill.id).pipe(withAuthContext(adminSessionId));
        const credit = yield* owner.one(BillIdRow, (k) =>
          k
            .insertInto("app_public.credits")
            .values({
              payer_id: otherPayerId,
              amount_cents: 3000,
              reason: "Goodwill",
              created_by: adminId,
            })
            .returning("id"),
        );
        yield* svc
          .applyCredit({ creditId: credit.id, billId: bill.id, amountCents: 2000 })
          .pipe(withAuthContext(adminSessionId));
        yield* owner.one(BillIdRow, (k) =>
          k
            .insertInto("app_public.credits")
            .values({
              payer_id: otherPayerId,
              amount_cents: 5000,
              reason: "Expired",
              created_by: adminId,
              // The table requires expires_at >= created_at, so an expired credit was created in the past.
              created_at: new Date("2019-12-01"),
              expires_at: new Date("2020-01-01"),
            })
            .returning("id"),
        );

        // 3000 - 2000 applied to the bill; the expired 5000 counts nothing.
        // My bills (getPayerBalance) and the admin's payer detail must agree.
        const balance = yield* svc
          .getPayerBalance(otherPayerId)
          .pipe(withAuthContext(adminSessionId));
        expect(balance.creditBalanceCents).toBe(1000);

        const detail = yield* svc
          .getPayerBillingDetail(otherPayerId)
          .pipe(withAuthContext(adminSessionId));
        expect(detail.balance.credit_balance_cents).toBe(1000);
      }),
    );

    effectIt.effect("auto-allocates the remainder after an explicit allocation", () =>
      Effect.gen(function* () {
        const svc = yield* BillingLedger;
        const bill = yield* svc
          .createBill({
            payerId: allocationPayerId,
            billingPeriodStart: "2026-12-01",
            billingPeriodEnd: "2026-12-31",
            lineItems: [
              {
                studentId,
                lineType: "lesson",
                description: "Monthly lessons",
                quantity: 4,
                unitPriceCents: 4500,
                amountCents: 18000,
              },
            ],
          })
          .pipe(withAuthContext(adminSessionId));
        yield* svc.issueBill(bill.id).pipe(withAuthContext(adminSessionId));
        const payment = yield* svc
          .recordPayment({
            payerId: allocationPayerId,
            amountCents: 18000,
            method: "cash",
            allocations: [{ billId: bill.id, amountCents: 5000 }],
          })
          .pipe(withAuthContext(adminSessionId));
        const allocations = yield* owner.all(AllocationRow, (k) =>
          k
            .selectFrom("app_public.payment_allocations")
            .select(["bill_id", "amount_cents"])
            .where("payment_id", "=", payment.id),
        );
        expect(allocations).toEqual([{ bill_id: bill.id, amount_cents: 18000 }]);
      }),
    );

    effectIt.effect("prevents cross-payer allocation", () =>
      Effect.gen(function* () {
        const svc = yield* BillingLedger;
        const bill = yield* svc
          .createBill({
            payerId,
            billingPeriodStart: "2026-12-01",
            billingPeriodEnd: "2026-12-31",
            lineItems: [
              {
                studentId,
                lineType: "lesson",
                description: "Monthly lessons",
                quantity: 4,
                unitPriceCents: 4500,
                amountCents: 18000,
              },
            ],
          })
          .pipe(withAuthContext(adminSessionId));
        yield* svc.issueBill(bill.id).pipe(withAuthContext(adminSessionId));
        const error = yield* Effect.flip(
          svc
            .recordPayment({
              payerId: otherPayerId,
              amountCents: 18000,
              method: "cash",
              allocations: [{ billId: bill.id, amountCents: 18000 }],
            })
            .pipe(withAuthContext(adminSessionId)),
        );
        expect(error.message).toBe("Cannot allocate across different payers");
      }),
    );

    effectIt.effect("applies a credit to a bill", () =>
      Effect.gen(function* () {
        const svc = yield* BillingLedger;
        const bill = yield* svc
          .createBill({
            payerId,
            billingPeriodStart: "2026-12-01",
            billingPeriodEnd: "2026-12-31",
            lineItems: [
              {
                studentId,
                lineType: "lesson",
                description: "Monthly lessons",
                quantity: 4,
                unitPriceCents: 4500,
                amountCents: 18000,
              },
            ],
          })
          .pipe(withAuthContext(adminSessionId));
        const credit = yield* owner.one(BillIdRow, (k) =>
          k
            .insertInto("app_public.credits")
            .values({
              payer_id: payerId,
              amount_cents: 5000,
              reason: "Referral bonus",
              created_by: adminId,
            })
            .returning("id"),
        );
        yield* svc.issueBill(bill.id).pipe(withAuthContext(adminSessionId));
        const application = yield* svc
          .applyCredit({
            creditId: credit.id,
            billId: bill.id,
            amountCents: 3000,
          })
          .pipe(withAuthContext(adminSessionId));
        expect(application.bill_id).toBe(bill.id);
        expect(application.amount_cents).toBe(3000);
      }),
    );

    effectIt.effect("prevents applying more than credit remaining", () =>
      Effect.gen(function* () {
        const svc = yield* BillingLedger;
        const bill = yield* svc
          .createBill({
            payerId,
            billingPeriodStart: "2026-12-01",
            billingPeriodEnd: "2026-12-31",
            lineItems: [
              {
                studentId,
                lineType: "lesson",
                description: "Monthly lessons",
                quantity: 4,
                unitPriceCents: 4500,
                amountCents: 18000,
              },
            ],
          })
          .pipe(withAuthContext(adminSessionId));
        const credit = yield* owner.one(BillIdRow, (k) =>
          k
            .insertInto("app_public.credits")
            .values({
              payer_id: payerId,
              amount_cents: 2000,
              reason: "Small credit",
              created_by: adminId,
            })
            .returning("id"),
        );
        const result = yield* Effect.result(
          svc
            .applyCredit({
              creditId: credit.id,
              billId: bill.id,
              amountCents: 5000,
            })
            .pipe(withAuthContext(adminSessionId)),
        );
        expect(result._tag).toBe("Failure");
      }),
    );

    effectIt.effect("prevents adjustment on draft bill", () =>
      Effect.gen(function* () {
        const svc = yield* BillingLedger;
        const bill = yield* svc
          .createBill({
            payerId,
            billingPeriodStart: "2026-12-01",
            billingPeriodEnd: "2026-12-31",
            lineItems: [
              {
                studentId,
                lineType: "lesson",
                description: "Monthly lessons",
                quantity: 4,
                unitPriceCents: 4500,
                amountCents: 18000,
              },
            ],
          })
          .pipe(withAuthContext(adminSessionId));
        const result = yield* Effect.result(
          svc
            .createAdjustment({
              billId: bill.id,
              amountCents: -5000,
              reason: "Late discount",
            })
            .pipe(withAuthContext(adminSessionId)),
        );
        expect(result._tag).toBe("Failure");
      }),
    );

    effectIt.effect("processes a refund and rejects excess refund", () =>
      Effect.gen(function* () {
        const svc = yield* BillingLedger;
        const bill = yield* svc
          .createBill({
            payerId,
            billingPeriodStart: "2026-12-01",
            billingPeriodEnd: "2026-12-31",
            lineItems: [
              {
                studentId,
                lineType: "lesson",
                description: "Monthly lessons",
                quantity: 4,
                unitPriceCents: 4500,
                amountCents: 18000,
              },
            ],
          })
          .pipe(withAuthContext(adminSessionId));
        yield* svc.issueBill(bill.id).pipe(withAuthContext(adminSessionId));
        const payment = yield* svc
          .recordPayment({
            payerId,
            amountCents: 10000,
            method: "cash",
            allocations: [{ billId: bill.id, amountCents: 10000 }],
          })
          .pipe(withAuthContext(adminSessionId));
        const refund = yield* svc
          .processRefund({
            paymentId: payment.id,
            amountCents: 10000,
            reason: "Full refund",
          })
          .pipe(withAuthContext(adminSessionId));
        expect(refund).toMatchObject({
          payment_id: payment.id,
          amount_cents: 10000,
        });
        const result = yield* Effect.result(
          svc
            .processRefund({
              paymentId: payment.id,
              amountCents: 1,
              reason: "Excess",
            })
            .pipe(withAuthContext(adminSessionId)),
        );
        expect(result._tag).toBe("Failure");
      }),
    );

    effectIt.effect("bill amounts are immutable after issue", () =>
      Effect.gen(function* () {
        const svc = yield* BillingLedger;
        const bill = yield* svc
          .createBill({
            payerId,
            billingPeriodStart: "2026-12-01",
            billingPeriodEnd: "2026-12-31",
            lineItems: [
              {
                studentId,
                lineType: "lesson",
                description: "Monthly lessons",
                quantity: 4,
                unitPriceCents: 4500,
                amountCents: 18000,
              },
            ],
          })
          .pipe(withAuthContext(adminSessionId));
        yield* svc.issueBill(bill.id).pipe(withAuthContext(adminSessionId));
        const result = yield* Effect.result(
          owner.exec((k) =>
            k.updateTable("app_public.bills").set({ total_cents: 99999 }).where("id", "=", bill.id),
          ),
        );
        expect(result._tag).toBe("Failure");
      }),
    );
  });
});
