// @ts-check
import { afterAll, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import pg from "pg";
import { WorkerJobs } from "../worker.ts";
import { jobRun, workerTestRuntime } from "./jobs.ts";
import { testDatabaseEnv } from "../../scripts/testDatabase.ts";

// The bills__remind job runs daily. It emails a reminder for each issued bill with an open balance
// that nobody has written to about for 7 days, if the bill was issued after reminders started, its
// lesson (if it has one) is completed, and its payer has an address.

const runtime = workerTestRuntime();
const pool = new pg.Pool({ connectionString: testDatabaseEnv().DATABASE_URL });
const suffix = () => crypto.randomUUID().replaceAll("-", "").slice(0, 10);
/** @type {string[]} */
const userIds = [];

/**
 * A payer with a verified primary address, or with none.
 * @param {{ withEmail?: boolean }} [options]
 */
async function payer({ withEmail = true } = {}) {
  const email = `remind-${suffix()}@example.invalid`;
  const created = await pool.query(
    "select id from app_private.really_create_user($1::citext, 'Pat Payer', null, true, $2::citext, 'testpass')",
    [`remind_${suffix()}`, withEmail ? email : null],
  );
  userIds.push(created.rows[0].id);
  return { id: /** @type {string} */ (created.rows[0].id), email };
}

/**
 * A 9000-cent bill issued now. `notifiedDaysAgo` backdates an email already sent about it;
 * `creditCents` is a credit already applied; `lessonStatus` bills a lesson in that state, and no
 * option means a bill with no lesson (a monthly bill). A bill cannot be issued in the past: its
 * issue time may not precede its creation, which the database sets.
 * @param {string} payerId
 * @param {{ status?: string, notifiedDaysAgo?: number, creditCents?: number, lessonStatus?: string }} [options]
 */
async function bill(payerId, options = {}) {
  const status = options.status ?? "issued";
  const created = await pool.query(
    `insert into app_public.bills
       (payer_id, bill_number, status, billing_period_start, billing_period_end, due_date,
        subtotal_cents, total_cents, issued_at, paid_at, voided_at)
     values ($1, app_public.next_bill_number(), $2::app_public.bill_status, current_date, current_date,
             current_date, 9000, 9000, now(),
             case when $2::text = 'paid' then now() end, case when $2::text = 'void' then now() end)
     returning id`,
    [payerId, status],
  );
  const id = /** @type {string} */ (created.rows[0].id);
  const lesson =
    options.lessonStatus === undefined
      ? null
      : (
          await pool.query(
            `insert into app_public.lessons
               (student_id, scheduled_at, duration_minutes, location_type, status, mileage_cents)
             values ($1, now(), 60, 'in_person_student_travels', $2::app_public.lesson_status, 0) returning id`,
            [payerId, options.lessonStatus],
          )
        ).rows[0].id;
  await pool.query(
    `insert into app_public.bill_line_items
       (bill_id, student_id, line_type, description, quantity, unit_price_cents, amount_cents, lesson_id)
     values ($1, $2, 'single_booking', '60-minute lesson', 1, 9000, 9000, $3)`,
    [id, payerId, lesson],
  );
  if (options.notifiedDaysAgo !== undefined) {
    await pool.query(
      `insert into app_public.bill_notifications (bill_id, channel, sent_at)
       values ($1, 'email', now() - make_interval(days => $2))`,
      [id, options.notifiedDaysAgo],
    );
  }
  if (options.creditCents !== undefined) {
    const credit = await pool.query(
      `insert into app_public.credits (payer_id, amount_cents, reason, created_by)
       values ($1, $2, 'test credit', $1) returning id`,
      [payerId, options.creditCents],
    );
    await pool.query(
      `insert into app_public.credit_applications (credit_id, bill_id, amount_cents)
       values ($1, $2, $3)`,
      [credit.rows[0].id, id, options.creditCents],
    );
  }
  return id;
}

/** The bills due a reminder `inDays` days from now. */
const due = async (inDays = 0) =>
  new Set(
    (
      await pool.query(
        "select app_private.bills_due_reminder(now() + make_interval(days => $1)) as id",
        [inDays],
      )
    ).rows.map((row) => row.id),
  );

const sweep = () =>
  runtime.runPromise(
    WorkerJobs.use((jobs) => Effect.promise(() => jobs.bills__remind({}, jobRun("bills__remind")))),
  );

/** The reminder jobs queued for these bills. */
async function queuedReminders(/** @type {string[]} */ billIds) {
  const jobs = await pool.query(
    `select j.payload from graphile_worker._private_jobs j
       join graphile_worker._private_tasks t on t.id = j.task_id
      where t.identifier = 'bills__email' and j.payload ->> 'bill_id' = any($1::text[])`,
    [billIds],
  );
  return jobs.rows.map((row) => row.payload);
}

afterAll(async () => {
  await pool.query(
    "delete from app_public.credit_applications where bill_id in (select id from app_public.bills where payer_id = any($1::uuid[]))",
    [userIds],
  );
  await pool.query("delete from app_public.credits where payer_id = any($1::uuid[])", [userIds]);
  await pool.query("delete from app_public.bills where payer_id = any($1::uuid[])", [userIds]);
  await pool.query("delete from app_public.lessons where student_id = any($1::uuid[])", [userIds]);
  await pool.query("delete from app_public.users where id = any($1)", [userIds]);
  await runtime.dispose();
  await pool.end();
});

describe("who is due a bill reminder", () => {
  test("a bill never emailed is due 7 days after it was issued, not before", async () => {
    const pat = await payer();
    const id = await bill(pat.id);

    expect((await due(6)).has(id)).toBe(false);
    expect((await due(7)).has(id)).toBe(true);
  });

  test("a bill emailed before is due 7 days after its last email, whatever its age", async () => {
    const pat = await payer();
    const reminded = await bill(pat.id, { notifiedDaysAgo: 3 });
    const lapsed = await bill(pat.id, { notifiedDaysAgo: 8 });

    const dueNow = await due();

    expect(dueNow.has(reminded)).toBe(false);
    expect(dueNow.has(lapsed)).toBe(true);
    // The reminded bill's turn comes 4 days on.
    expect((await due(3)).has(reminded)).toBe(false);
    expect((await due(4)).has(reminded)).toBe(true);
  });

  test("the latest email counts, not the first", async () => {
    const pat = await payer();
    const id = await bill(pat.id, { notifiedDaysAgo: 20 });
    await pool.query(
      `insert into app_public.bill_notifications (bill_id, channel, sent_at)
       values ($1, 'email', now() - interval '2 days')`,
      [id],
    );

    expect((await due()).has(id)).toBe(false);
  });

  test("a paid, void or draft bill is never due, and neither is a bill a credit has covered", async () => {
    const pat = await payer();
    const paid = await bill(pat.id, { status: "paid", notifiedDaysAgo: 30 });
    const voided = await bill(pat.id, { status: "void", notifiedDaysAgo: 30 });
    const draft = await bill(pat.id, { status: "draft", notifiedDaysAgo: 30 });
    const covered = await bill(pat.id, { notifiedDaysAgo: 30, creditCents: 9000 });
    const partlyCovered = await bill(pat.id, { notifiedDaysAgo: 30, creditCents: 4000 });

    const dueNow = await due();

    expect(dueNow.has(paid)).toBe(false);
    expect(dueNow.has(voided)).toBe(false);
    expect(dueNow.has(draft)).toBe(false);
    expect(dueNow.has(covered)).toBe(false);
    expect(dueNow.has(partlyCovered)).toBe(true);
  });
});

describe("which bills get reminders at all", () => {
  test("a bill issued before reminders started is never due, however old", async () => {
    const pat = await payer();
    const id = await bill(pat.id, { notifiedDaysAgo: 30 });
    const started = await pool.query("select starts_at from app_private.bill_reminder_settings");

    // Reminders "start" an hour from now, so the bill above counts as one from before.
    await pool.query(
      "update app_private.bill_reminder_settings set starts_at = now() + interval '1 hour'",
    );
    try {
      expect((await due(365)).has(id)).toBe(false);
    } finally {
      await pool.query("update app_private.bill_reminder_settings set starts_at = $1", [
        started.rows[0].starts_at,
      ]);
    }
    expect((await due(365)).has(id)).toBe(true);
  });

  test("a bill for a lesson that has not happened is not due; a completed lesson's bill is", async () => {
    const pat = await payer();
    const scheduled = await bill(pat.id, { notifiedDaysAgo: 30, lessonStatus: "scheduled" });
    const completed = await bill(pat.id, { notifiedDaysAgo: 30, lessonStatus: "completed" });
    const monthly = await bill(pat.id, { notifiedDaysAgo: 30 });

    const dueNow = await due();

    expect(dueNow.has(scheduled)).toBe(false);
    expect(dueNow.has(completed)).toBe(true);
    expect(dueNow.has(monthly)).toBe(true);
  });

  test("a payer with no address is skipped: no job is queued for them, today or tomorrow", async () => {
    const mute = await payer({ withEmail: false });
    const id = await bill(mute.id, { notifiedDaysAgo: 30 });

    expect((await due()).has(id)).toBe(false);
    await sweep();

    expect(await queuedReminders([id])).toEqual([]);
  });
});

describe("the daily reminder sweep", () => {
  test("queues one reminder for each due bill, and the same one again if it runs twice", async () => {
    const pat = await payer();
    const dueBill = await bill(pat.id, { notifiedDaysAgo: 9 });
    const notDue = await bill(pat.id, { notifiedDaysAgo: 2 });

    await sweep();
    await sweep();

    expect(await queuedReminders([dueBill, notDue])).toEqual([
      { bill_id: dueBill, kind: "reminder" },
    ]);
  });

  test("a sent reminder is a notification row and makes the bill not due for another 7 days", async () => {
    const pat = await payer();
    const id = await bill(pat.id, { notifiedDaysAgo: 9 });
    await sweep();
    await pool.query(
      "delete from graphile_worker._private_jobs jobs using graphile_worker._private_tasks tasks where tasks.id = jobs.task_id and tasks.identifier = 'bills__email' and jobs.payload ->> 'bill_id' = $1",
      [id],
    );

    await runtime.runPromise(
      WorkerJobs.use((jobs) =>
        Effect.promise(() =>
          jobs.bills__email({ bill_id: id, kind: "reminder" }, jobRun("bills__email")),
        ),
      ),
    );

    const sent = await pool.query(
      "select channel from app_public.bill_notifications where bill_id = $1",
      [id],
    );
    expect(sent.rows).toEqual([{ channel: "email" }, { channel: "email" }]);
    expect((await due()).has(id)).toBe(false);
    const mail = await pool.query(
      "delete from graphile_worker._private_jobs jobs using graphile_worker._private_tasks tasks where tasks.id = jobs.task_id and tasks.identifier = 'send_email' and jobs.payload -> 'options' ->> 'to' = $1 returning jobs.payload",
      [pat.email],
    );
    expect(mail.rows[0].payload.options.subject).toMatch(/^Reminder: invoice #\d+: \$90\.00 due$/);
  });
});
