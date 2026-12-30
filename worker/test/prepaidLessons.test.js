// @ts-check
import { afterAll, expect, test } from "bun:test";
import { Effect } from "effect";
import pg from "pg";
import { WorkerJobs } from "../worker.ts";
import { jobRun, workerTestRuntime } from "./jobs.ts";
import { testDatabaseEnv } from "../../scripts/testDatabase.ts";

const runtime = workerTestRuntime();
const pool = new pg.Pool({ connectionString: testDatabaseEnv().DATABASE_URL });

afterAll(async () => {
  await runtime.dispose();
  await pool.end();
});

test("a failed generation keeps Postgres's words off the payment the browser reads", async () => {
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
  const created = await pool.query(
    "select id from app_private.really_create_user($1::citext, 'Prepaid Pat', null, true, $2::citext, 'testpass')",
    [`prepaid_${suffix}`, `prepaid-${suffix}@example.invalid`],
  );
  const studentId = created.rows[0].id;
  const rate = await pool.query(
    "insert into app_public.student_rates (student_id, rate_cents, lesson_duration_minutes, location_type, billing_model) values ($1, 5000, 60, 'online', 'monthly_prepaid') returning id",
    [studentId],
  );
  await pool.query(
    "insert into app_public.recurring_schedules (student_rate_id, day_of_week, local_start_time, timezone, starts_on) values ($1, 1, '16:00', 'America/Chicago', '2042-05-01')",
    [rate.rows[0].id],
  );
  await pool.query(
    "insert into app_public.monthly_payments (student_id, billing_month, amount_cents) values ($1, '2042-05-01', 20000)",
    [studentId],
  );
  // Postgres refuses this student's lessons, as a constraint or trigger would.
  const refuse = `refuse_lessons_${suffix}`;
  await pool.query(
    `create function app_private.${refuse}() returns trigger language plpgsql as $$
     begin raise exception 'internal message' using detail = 'internal detail', hint = 'internal hint'; end $$`,
  );
  try {
    await pool.query(
      `create trigger ${refuse} before insert on app_public.lessons for each row
       when (new.student_id = '${studentId}') execute function app_private.${refuse}()`,
    );

    const run = runtime.runPromise(
      WorkerJobs.use((jobs) =>
        Effect.promise(() =>
          jobs.lessons__generate_prepaid_period(
            { studentId, billingMonth: "2042-05-01" },
            jobRun("lessons__generate_prepaid_period"),
          ),
        ),
      ),
    );
    // The job still fails, so graphile retries it.
    await expect(run).rejects.toThrow();

    const payment = await pool.query(
      "select generation_status, generation_error from app_public.monthly_payments where student_id = $1",
      [studentId],
    );
    expect(payment.rows).toEqual([
      { generation_status: "failed", generation_error: "Lessons were not created" },
    ]);
  } finally {
    await pool.query(`drop function app_private.${refuse}() cascade`);
    await pool.query("delete from app_public.users where id = $1", [studentId]);
  }
});
