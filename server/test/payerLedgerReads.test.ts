import { it, expect, describe, beforeAll, afterAll } from "vitest";
import pg from "pg";

/**
 * Only the payer and admins read a payer's bills, payments, credits, discounts and tax exemptions.
 * A family member who is not the billing contact (a child) reads none of them, nor the rows that
 * hang off a bill.
 */

let ownerPool: pg.Pool;
let visitorPool: pg.Pool;

const ids = { admin: "", parent: "", kid: "", adult: "", stranger: "" };
const sessions = { admin: "", parent: "", kid: "", adult: "", stranger: "" };

describe("ledger reads", () => {
  beforeAll(async () => {
    ownerPool = new pg.Pool({ connectionString: forceIpv4(requiredEnv("DATABASE_URL")) });
    visitorPool = new pg.Pool({ connectionString: forceIpv4(requiredEnv("AUTH_DATABASE_URL")) });

    ids.admin = await createUser("test_ledger_admin", "admin");
    ids.parent = await createUser("test_ledger_parent", "parent");
    ids.kid = await createUser("test_ledger_kid", "student");
    ids.adult = await createUser("test_ledger_adult", "student");
    ids.stranger = await createUser("test_ledger_stranger", "student");

    const family = await owner(
      `insert into app_public.families (slug, name) values ('payer-reads-family', 'Payer Reads Family') returning id`,
    );
    await owner(
      `insert into app_public.family_memberships (family_id, user_id, is_owner, is_billing_contact)
       values ($1, $2, true, true), ($1, $3, false, false)`,
      [family.rows[0].id, ids.parent, ids.kid],
    );

    for (const name of Object.keys(ids) as (keyof typeof ids)[]) {
      const r = await owner(`insert into app_private.sessions (user_id) values ($1) returning id`, [
        ids[name],
      ]);
      sessions[name] = r.rows[0].id;
    }

    // The family's payer is the parent; the adult has no family and pays for themself.
    await seedLedger(ids.parent, 1);
    await seedLedger(ids.adult, 2);
  }, 120_000);

  afterAll(async () => {
    await ownerPool?.end();
    await visitorPool?.end();
  }, 30_000);

  it("a payer reads their own ledger and the rows of the bill", async () => {
    expect(await ledgerSeenBy(sessions.parent)).toEqual(all([ids.parent]));
    expect(await ledgerSeenBy(sessions.adult)).toEqual(all([ids.adult]));
  });

  it("a family child reads none of the family's ledger", async () => {
    expect(await ledgerSeenBy(sessions.kid)).toEqual(NONE);
  });

  it("a stranger and a signed-out visitor read none", async () => {
    expect(await ledgerSeenBy(sessions.stranger)).toEqual(NONE);
    expect(await ledgerSeenBy("")).toEqual(NONE);
  });

  it("an admin reads every payer's ledger", async () => {
    const both = [ids.parent, ids.adult].sort();
    expect(await ledgerSeenBy(sessions.admin)).toEqual({
      ...all(both),
      lineItems: 2,
      allocations: 2,
    });
  });
});

const NONE = {
  bills: [],
  lineItems: 0,
  payments: [],
  allocations: 0,
  credits: [],
  discounts: [],
  taxExemptions: [],
};
const all = (payerIds: string[]) => ({
  bills: payerIds,
  lineItems: payerIds.length,
  payments: payerIds,
  allocations: payerIds.length,
  credits: payerIds,
  discounts: payerIds,
  taxExemptions: payerIds,
});

async function seedLedger(payerId: string, paymentNumber: number) {
  const bill = await owner(
    `insert into app_public.bills (payer_id, bill_number, billing_period_start, billing_period_end, due_date, subtotal_cents, discount_cents, tax_cents, total_cents, status)
     values ($1, app_public.next_bill_number(), '2026-07-01', '2026-07-31', '2026-07-15', 10000, 0, 0, 10000, 'draft')
     returning id`,
    [payerId],
  );
  const billId = bill.rows[0].id;
  await owner(
    `insert into app_public.bill_line_items (bill_id, student_id, line_type, description, quantity, unit_price_cents, amount_cents)
     values ($1, $2, 'lesson', 'Lesson', 1, 10000, 10000)`,
    [billId, payerId],
  );
  await owner(`update app_public.bills set status = 'issued', issued_at = now() where id = $1`, [
    billId,
  ]);
  const payment = await owner(
    `insert into app_public.payments (payer_id, payment_number, amount_cents, method, received_at)
     values ($1, $2, 10000, 'check', now()) returning id`,
    [payerId, paymentNumber],
  );
  await owner(
    `insert into app_public.payment_allocations (payment_id, bill_id, amount_cents)
     values ($1, $2, 10000)`,
    [payment.rows[0].id, billId],
  );
  await owner(
    `insert into app_public.credits (payer_id, amount_cents, reason, created_by)
     values ($1, 500, 'Referral bonus', $2)`,
    [payerId, ids.admin],
  );
  await owner(
    `insert into app_public.discounts (payer_id, label, discount_type, discount_value, effective_from, created_by)
     values ($1, 'Sibling', 'percentage', 10, '2026-07-01', $2)`,
    [payerId, ids.admin],
  );
  const taxRate = await owner(
    `insert into app_public.tax_rates (label, jurisdiction, rate_percent, effective_from, created_by)
     values ('Sales tax', 'Test', 8.25, '2026-07-01', $1) returning id`,
    [ids.admin],
  );
  await owner(
    `insert into app_public.tax_exemptions (payer_id, tax_rate_id, exemption_reason, effective_from, created_by)
     values ($1, $2, 'Nonprofit', '2026-07-01', $3)`,
    [payerId, taxRate.rows[0].id, ids.admin],
  );
}

/** What the session reads of the ledger rows these tests seeded. */
async function ledgerSeenBy(sessionId: string) {
  const payers = [ids.parent, ids.adult];
  return asVisitor(sessionId, async (c) => {
    const payerIds = async (table: string) =>
      (
        await c.query(`select payer_id from app_public.${table} where payer_id = any($1)`, [payers])
      ).rows
        .map((r) => r.payer_id as string)
        .sort();
    const count = async (text: string) => Number((await c.query(text, [payers])).rows[0].count);
    return {
      bills: await payerIds("bills"),
      // Child tables are filtered by the bill and payment policies, not by a payer column.
      lineItems: await count(
        `select count(*) from app_public.bill_line_items li
          join app_public.bills b on b.id = li.bill_id where b.payer_id = any($1)`,
      ),
      payments: await payerIds("payments"),
      allocations: await count(
        `select count(*) from app_public.payment_allocations pa
          join app_public.payments p on p.id = pa.payment_id where p.payer_id = any($1)`,
      ),
      credits: await payerIds("credits"),
      discounts: await payerIds("discounts"),
      taxExemptions: await payerIds("tax_exemptions"),
    };
  });
}

async function createUser(username: string, role: string): Promise<string> {
  const r = await owner(
    `select id from app_private.really_create_user($1::citext, $1, null, true, $2::citext, $3)`,
    [username, `${username.replace(/_/g, "-")}@test.com`, `${username}123`],
  );
  await owner(`update app_public.users set role = $1 where id = $2`, [role, r.rows[0].id]);
  return r.rows[0].id;
}

function owner(text: string, params?: unknown[]) {
  return ownerPool.query(text, params);
}

/** Runs `fn` as the visitor role for one session, then rolls back. */
async function asVisitor<T>(sessionId: string, fn: (client: pg.PoolClient) => Promise<T>) {
  const client = await visitorPool.connect();
  try {
    await client.query("begin");
    await client.query(`set local role "${requiredEnv("DATABASE_VISITOR")}"`);
    await client.query("select set_config('my.session_id', $1, true)", [sessionId]);
    return await fn(client);
  } finally {
    await client.query("rollback");
    client.release();
  }
}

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
