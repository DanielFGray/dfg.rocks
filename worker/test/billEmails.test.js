// @ts-check
import { afterAll, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import pg from "pg";
import { WorkerJobs } from "../worker.ts";
import { jobRun, workerTestRuntime } from "./jobs.ts";
import { testDatabaseEnv } from "../../scripts/testDatabase.ts";

// The bills__email job mails an issued bill's open balance to its payer, with a link that signs the
// payer in once and opens the bill.

const runtime = workerTestRuntime();
const pool = new pg.Pool({ connectionString: testDatabaseEnv().DATABASE_URL });
const suffix = () => crypto.randomUUID().replaceAll("-", "").slice(0, 10);
/** @type {string[]} */
const userIds = [];

/** A payer with one primary address, verified or not. */
async function payer(/** @type {boolean} */ verified) {
  const email = `bill-${suffix()}@example.invalid`;
  const created = await pool.query(
    "select id from app_private.really_create_user($1::citext, 'Pat Payer', null, $2, $3::citext, 'testpass')",
    [`bill_${suffix()}`, verified, email],
  );
  userIds.push(created.rows[0].id);
  return { id: /** @type {string} */ (created.rows[0].id), email };
}

/** An issued bill for 9000 cents with two lines, less `paidCents` already paid by credit. */
async function issuedBill(
  /** @type {string} */ payerId,
  /** @type {{ status?: string, creditCents?: number }} */ options = {},
) {
  const status = options.status ?? "issued";
  const bill = await pool.query(
    `insert into app_public.bills
       (payer_id, bill_number, status, billing_period_start, billing_period_end, due_date,
        subtotal_cents, total_cents, issued_at, paid_at)
     values ($1, app_public.next_bill_number(), $2::app_public.bill_status, current_date, current_date, current_date,
             9000, 9000, now(), case when $2::text = 'paid' then now() end)
     returning id, bill_number`,
    [payerId, status],
  );
  const { id } = bill.rows[0];
  await pool.query(
    `insert into app_public.bill_line_items
       (bill_id, student_id, line_type, description, quantity, unit_price_cents, amount_cents)
     values ($1, $2, 'single_booking', '60-minute lesson', 1, 7500, 7500),
            ($1, $2, 'fee', 'Mileage for the home visit', 1, 1500, 1500)`,
    [id, payerId],
  );
  return {
    id: /** @type {string} */ (id),
    number: /** @type {number} */ (bill.rows[0].bill_number),
  };
}

/** Runs the job, as graphile would, and returns the mails it queued for `address`. */
async function runEmail(/** @type {string} */ billId, /** @type {string} */ address) {
  await runtime.runPromise(
    WorkerJobs.use((jobs) =>
      Effect.promise(() =>
        jobs.bills__email({ bill_id: billId, kind: "invoice" }, jobRun("bills__email")),
      ),
    ),
  );
  const sent = await pool.query(
    "delete from graphile_worker._private_jobs jobs using graphile_worker._private_tasks tasks where tasks.id = jobs.task_id and tasks.identifier = 'send_email' and jobs.payload -> 'options' ->> 'to' = $1 returning jobs.payload",
    [address],
  );
  return sent.rows.map((row) => row.payload);
}

const notifications = async (/** @type {string} */ billId) =>
  (
    await pool.query("select channel from app_public.bill_notifications where bill_id = $1", [
      billId,
    ])
  ).rows;

const verify = async (/** @type {string} */ token) =>
  (await pool.query("select id from app_private.verify_magic_link($1)", [token])).rows[0]?.id ??
  null;

afterAll(async () => {
  await pool.query("delete from app_public.bills where payer_id = any($1::uuid[])", [userIds]);
  await pool.query("delete from app_public.users where id = any($1)", [userIds]);
  await runtime.dispose();
  await pool.end();
});

describe("the invoice email", () => {
  test("lists the lines and the amount due, and its link signs the payer in once to open the bill", async () => {
    const pat = await payer(true);
    const bill = await issuedBill(pat.id);

    const [mail, ...rest] = await runEmail(bill.id, pat.email);

    expect(rest).toEqual([]);
    expect(mail.template).toBe("bill_email.mjml");
    expect(mail.options.subject).toBe(`Invoice #${bill.number}: $90.00 due`);
    expect(mail.variables).toMatchObject({
      displayName: "Pat Payer",
      amountDue: "$90.00",
      rows: [
        { description: "60-minute lesson", amount: "$75.00" },
        { description: "Mileage for the home visit", amount: "$15.00" },
      ],
    });
    const link = new URL(mail.variables.billLink);
    expect(link.pathname).toBe("/magic-login");
    expect(link.searchParams.get("redirect")).toBe(`/bills/${bill.id}`);
    const token = /** @type {string} */ (link.searchParams.get("token"));
    expect(await notifications(bill.id)).toEqual([{ channel: "email" }]);

    // The token signs the payer in once.
    expect(await verify(token)).toBe(pat.id);
    expect(await verify(token)).toBeNull();
  });

  test("stores only a hash of the token, and the link works for 8 days", async () => {
    const pat = await payer(true);
    const bill = await issuedBill(pat.id);
    const [mail] = await runEmail(bill.id, pat.email);
    const token = /** @type {string} */ (
      new URL(mail.variables.billLink).searchParams.get("token")
    );

    const stored = await pool.query(
      "select token_hash, expires_at - now() as valid_for from app_private.sign_in_links where user_id = $1",
      [pat.id],
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0].token_hash).not.toContain(token);
    // A day longer than the 7 days between reminders, so the newest email's link is always live.
    expect(stored.rows[0].valid_for.days).toBe(7);

    await pool.query(
      "update app_private.sign_in_links set expires_at = now() - interval '1 second' where user_id = $1",
      [pat.id],
    );
    expect(await verify(token)).toBeNull();
  });

  test("a bill's links stop working when the bill is paid or voided, and other bills' links stay", async () => {
    const pat = await payer(true);
    const paid = await issuedBill(pat.id);
    const voided = await issuedBill(pat.id);
    const open = await issuedBill(pat.id);
    const tokens = [];
    for (const bill of [paid, voided, open]) {
      const [mail] = await runEmail(bill.id, pat.email);
      tokens.push(
        /** @type {string} */ (new URL(mail.variables.billLink).searchParams.get("token")),
      );
    }

    await pool.query("update app_public.bills set status = 'paid', paid_at = now() where id = $1", [
      paid.id,
    ]);
    await pool.query("update app_public.bills set status = 'void', voided_at = now() where id = $1", [
      voided.id,
    ]);

    expect(await verify(tokens[0])).toBeNull();
    expect(await verify(tokens[1])).toBeNull();
    expect(await verify(tokens[2])).toBe(pat.id);
  });

  test("opens the bill without a sign-in token when the payer's address is not verified", async () => {
    const pat = await payer(false);
    const bill = await issuedBill(pat.id);

    const [mail] = await runEmail(bill.id, pat.email);

    expect(new URL(mail.variables.billLink).pathname).toBe(`/bills/${bill.id}`);
    expect(new URL(mail.variables.billLink).search).toBe("");
    const links = await pool.query("select 1 from app_private.sign_in_links where user_id = $1", [
      pat.id,
    ]);
    expect(links.rows).toEqual([]);
  });

  test("sends nothing for a bill paid before the job ran", async () => {
    const pat = await payer(true);
    const bill = await issuedBill(pat.id, { status: "paid" });

    expect(await runEmail(bill.id, pat.email)).toEqual([]);
    expect(await notifications(bill.id)).toEqual([]);
  });
});
