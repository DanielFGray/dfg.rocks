import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { Effect } from "effect";
import { isPayableAmount, payableRange } from "../../shared/billPayment.js";
import { MyBills } from "../services/myBills.js";
import { withAuthContext } from "../visitor.js";
import { runApiEffect } from "./apiHandler.js";

describe("the amounts payable online toward a bill", () => {
  it("runs from half the open balance, rounded up, to all of it", () => {
    expect(payableRange(10_000)).toEqual({ minCents: 5000, maxCents: 10_000 });
    expect(payableRange(10_001)).toEqual({ minCents: 5001, maxCents: 10_001 });
  });

  it("raises half of a small balance to Stripe's 50-cent minimum charge", () => {
    expect(payableRange(60)).toEqual({ minCents: 50, maxCents: 60 });
    expect(payableRange(50)).toEqual({ minCents: 50, maxCents: 50 });
  });

  it("offers nothing for a balance Stripe cannot charge", () => {
    expect(payableRange(49)).toBeNull();
    expect(payableRange(0)).toBeNull();
    expect(payableRange(-5)).toBeNull();
  });

  it("accepts the bounds and refuses everything outside them", () => {
    expect(isPayableAmount(10_000, 5000)).toBe(true);
    expect(isPayableAmount(10_000, 10_000)).toBe(true);
    expect(isPayableAmount(10_000, 4999)).toBe(false);
    expect(isPayableAmount(10_000, 10_001)).toBe(false);
    expect(isPayableAmount(10_000, 7500.5)).toBe(false);
    expect(isPayableAmount(10_000, Number.NaN)).toBe(false);
    expect(isPayableAmount(30, 30)).toBe(false);
  });
});

const runId = Math.random().toString(36).slice(2, 8);
let ownerPool: pg.Pool;
let payerId = "";
let payerSession = "";
let outsiderSession = "";

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function forceIpv4(urlString: string): string {
  const url = new URL(urlString);
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url.toString();
}

async function createUser(name: string, role: string): Promise<{ id: string; session: string }> {
  const username = `payable_${name}_${runId}`;
  const created = await ownerPool.query(
    `select id from app_private.really_create_user($1::citext, $1, null, true, $2::citext, $3)`,
    [username, `${username}@test.com`, `${username}123`],
  );
  const id = created.rows[0].id as string;
  await ownerPool.query(`update app_public.users set role = $1 where id = $2`, [role, id]);
  const session = await ownerPool.query(
    `insert into app_private.sessions (user_id) values ($1) returning id`,
    [id],
  );
  return { id, session: session.rows[0].id };
}

async function issuedBill(totalCents: number, status = "issued"): Promise<string> {
  const result = await ownerPool.query(
    `insert into app_public.bills
       (payer_id, bill_number, status, billing_period_start, billing_period_end,
        subtotal_cents, total_cents, issued_at, paid_at)
     values ($1, app_public.next_bill_number(), $3::app_public.bill_status, current_date,
             current_date, $2, $2, now(),
             case when $3::text = 'paid' then now() end)
     returning id`,
    [payerId, totalCents, status],
  );
  return result.rows[0].id;
}

const payable = (session: string, billId: string, amountCents: number) =>
  runApiEffect(
    MyBills.use((myBills) => myBills.payableBill(billId, amountCents)).pipe(
      withAuthContext(session),
      Effect.result,
    ),
  );

beforeAll(async () => {
  ownerPool = new pg.Pool({ connectionString: forceIpv4(requiredEnv("DATABASE_URL")) });
  const payer = await createUser("payer", "parent");
  payerId = payer.id;
  payerSession = payer.session;
  outsiderSession = (await createUser("outsider", "parent")).session;
}, 120_000);

afterAll(async () => {
  await ownerPool?.end();
});

describe("MyBills.payableBill", () => {
  it("accepts an amount inside the bounds and names the bill to charge", async () => {
    const billId = await issuedBill(10_000);

    const result = await payable(payerSession, billId, 6000);

    expect(result._tag).toBe("Success");
    expect(result._tag === "Success" && result.success).toMatchObject({
      id: billId,
      payerId,
    });
  });

  it("refuses an amount under half or over the open balance", async () => {
    const billId = await issuedBill(10_000);

    expect((await payable(payerSession, billId, 4999))._tag).toBe("Failure");
    expect((await payable(payerSession, billId, 10_001))._tag).toBe("Failure");
  });

  it("takes the open balance after credits and payments, not the bill's total", async () => {
    const billId = await issuedBill(10_000);
    const payment = await ownerPool.query(
      `insert into app_public.payments (payer_id, payment_number, amount_cents, method)
       values ($1, app_public.next_payment_number(), 6000, 'cash') returning id`,
      [payerId],
    );
    await ownerPool.query(
      `insert into app_public.payment_allocations (payment_id, bill_id, amount_cents)
       values ($1, $2, 6000)`,
      [payment.rows[0].id, billId],
    );

    // 4000 is open: the range is 2000 to 4000.
    expect((await payable(payerSession, billId, 4001))._tag).toBe("Failure");
    expect((await payable(payerSession, billId, 4000))._tag).toBe("Success");
    expect((await payable(payerSession, billId, 1999))._tag).toBe("Failure");
  });

  it("refuses a bill that is not issued", async () => {
    const paid = await issuedBill(10_000, "paid");

    expect((await payable(payerSession, paid, 10_000))._tag).toBe("Failure");
  });

  it("does not show a bill to someone it does not belong to", async () => {
    const billId = await issuedBill(10_000);

    expect((await payable(outsiderSession, billId, 10_000))._tag).toBe("Failure");
  });
});
