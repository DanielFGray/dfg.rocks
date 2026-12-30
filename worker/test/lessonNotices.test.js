// @ts-check
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createECDH, randomBytes } from "node:crypto";
import { Effect } from "effect";
import pg from "pg";
import { WorkerJobs } from "../worker.ts";
import { jobRun, workerTestRuntime } from "./jobs.ts";
import { testDatabaseEnv } from "../../scripts/testDatabase.ts";
import { Push } from "../../server/services/push.ts";
import { PushFake } from "../../server/services/pushFake.ts";

// Lesson-change notices: a statement that books, moves or cancels lessons queues
// lessons__notify_change, which queues each told user's email and lessons__push job.

const runtime = workerTestRuntime();
const pool = new pg.Pool({ connectionString: testDatabaseEnv().DATABASE_URL });
const suffix = () => crypto.randomUUID().replaceAll("-", "").slice(0, 10);

/** @typedef {{ id: string, email: string, sessionId: string, endpoint: string }} Person */
/** @type {Record<"teacher" | "helper" | "parent" | "student", Person>} */
let people;

/** A verified user with the role, signed in on one browser that turned push on. */
async function person(/** @type {string} */ name, /** @type {string} */ role) {
  const email = `lesson-notice-${suffix()}@example.invalid`;
  const created = await pool.query(
    "select id from app_private.really_create_user($1::citext, $2, null, true, $3::citext, 'testpass')",
    [`lesson_${suffix()}`, name, email],
  );
  const id = created.rows[0].id;
  await pool.query("update app_public.users set role = $2 where id = $1", [id, role]);
  const session = await pool.query(
    "insert into app_private.sessions (user_id) values ($1) returning id",
    [id],
  );
  const device = createECDH("prime256v1");
  device.generateKeys();
  const endpoint = `https://fcm.googleapis.com/fcm/send/${suffix()}`;
  await runtime.runPromise(
    Push.use((push) =>
      push.saveSubscription(session.rows[0].id, {
        endpoint,
        keys: {
          p256dh: device.getPublicKey().toString("base64url"),
          auth: randomBytes(16).toString("base64url"),
        },
      }),
    ),
  );
  return { id, email, sessionId: session.rows[0].id, endpoint };
}

beforeAll(async () => {
  people = {
    teacher: await person("Teacher Tess", "admin"),
    helper: await person("Helper Hal", "teacher"),
    parent: await person("Parent Pat", "parent"),
    student: await person("Sam", "student"),
  };
  const family = await pool.query(
    "insert into app_public.families (slug, name) values ($1, 'Lesson family') returning id",
    [`lesson-${suffix()}`],
  );
  await pool.query(
    "insert into app_public.family_memberships (family_id, user_id, is_owner, is_billing_contact) values ($1, $2, true, true), ($1, $3, false, false)",
    [family.rows[0].id, people.parent.id, people.student.id],
  );
});

afterAll(async () => {
  const ids = Object.values(people).map((one) => one.id);
  await pool.query("delete from app_public.users where id = any($1)", [ids]);
  await takeJobs("lessons__notify_change", "student_id", ids);
  await runtime.dispose();
  await pool.end();
});

beforeEach(async () => {
  const ids = Object.values(people).map((one) => one.id);
  await pool.query("delete from app_public.lessons where student_id = any($1)", [ids]);
  await pool.query("delete from app_public.notice_opt_outs where user_id = any($1)", [ids]);
  await takeJobs("lessons__notify_change", "student_id", ids);
});

/** Removes and returns the queued payloads of `task` whose `key` is one of `values`. */
async function takeJobs(
  /** @type {string} */ task,
  /** @type {string} */ key,
  /** @type {string[]} */ values,
) {
  const taken = await pool.query(
    "delete from graphile_worker._private_jobs jobs using graphile_worker._private_tasks tasks where tasks.id = jobs.task_id and tasks.identifier = $1 and jobs.payload ->> $2 = any($3) returning jobs.payload",
    [task, key, values],
  );
  return taken.rows.map((row) => row.payload);
}

async function runJob(
  /** @type {"lessons__notify_change" | "lessons__push" | "lessons__generate_prepaid_period"} */ name,
  /** @type {unknown} */ payload,
) {
  await runtime.runPromise(
    WorkerJobs.use((jobs) => Effect.promise(() => jobs[name](payload, jobRun(name)))),
  );
}

/** Runs `statement` in one transaction, as the request of `actor` when one is given. */
async function change(
  /** @type {Person | null} */ actor,
  /** @type {string} */ statement,
  /** @type {unknown[]} */ values,
) {
  const client = await pool.connect();
  try {
    await client.query("begin");
    if (actor)
      await client.query("select set_config('my.session_id', $1, true)", [actor.sessionId]);
    const result = await client.query(statement, values);
    await client.query("commit");
    return result.rows;
  } finally {
    client.release();
  }
}

/** Runs the queued notice jobs and returns what each of our people got, by their names here. */
async function delivered() {
  await runtime.runPromise(PushFake.use((fake) => fake.reset));
  for (const payload of await takeJobs("lessons__notify_change", "student_id", [people.student.id]))
    await runJob("lessons__notify_change", payload);
  for (const payload of await takeJobs(
    "lessons__push",
    "user_id",
    Object.values(people).map((one) => one.id),
  ))
    await runJob("lessons__push", payload);
  const received = await runtime.runPromise(PushFake.use((fake) => fake.received));
  const emails = await pool.query(
    "delete from graphile_worker._private_jobs jobs using graphile_worker._private_tasks tasks where tasks.id = jobs.task_id and tasks.identifier = 'send_email' and jobs.payload -> 'options' ->> 'to' = any($1) returning jobs.payload",
    [Object.values(people).map((one) => one.email)],
  );
  const names = Object.keys(people).sort();
  const who = (/** @type {(one: Person) => boolean} */ has) =>
    names.filter((name) => has(people[/** @type {keyof typeof people} */ (name)]));
  return {
    pushed: who((one) => received.some((push) => push.endpoint === one.endpoint)),
    emailed: who((one) => emails.rows.some((row) => row.payload.options.to === one.email)),
    /** The email `one` got. */
    mail: (/** @type {Person} */ one) =>
      emails.rows.find((row) => row.payload.options.to === one.email)?.payload,
  };
}

const book = (/** @type {Person | null} */ actor, /** @type {string[]} */ ...times) =>
  change(
    actor,
    "insert into app_public.lessons (student_id, scheduled_at, duration_minutes, location_type) select $1, t, 60, 'online' from unnest($2::timestamptz[]) t returning id",
    [people.student.id, times],
  );

/** A lesson that is already there, with its booking's notice dropped. */
async function booked(time = "2041-03-04T22:00:00Z") {
  const [{ id }] = await book(null, time);
  await takeJobs("lessons__notify_change", "student_id", [people.student.id]);
  return /** @type {string} */ (id);
}

describe("lesson-change notices", () => {
  test("a booking tells the student, their parent and staff at once, but not who booked it", async () => {
    await book(people.teacher, "2041-03-04T22:00:00Z");
    const got = await delivered();

    expect(got.pushed).toEqual(["helper", "parent", "student"]);
    expect(got.emailed).toEqual(["helper", "parent", "student"]);
    const mail = got.mail(people.parent);
    expect(mail.options.subject).toBe("Lesson booked for Sam");
    expect(mail.variables.rows).toEqual([{ text: "Mon, Mar 4, 4:00 PM · 60 min · Online" }]);
    expect(mail.variables.lessonsLink).toEndWith("/my-lessons");
    expect(got.mail(people.helper).variables.lessonsLink).toEndWith("/lessons");
    const link = new URL(mail.variables.unsubscribeLink);
    expect(link.searchParams.get("kind")).toBe("lesson_change");
    expect(link.searchParams.get("user")).toBe(people.parent.id);
    expect(mail.options.headers["List-Unsubscribe"]).toContain("kind=lesson_change");
  });

  test("a move states the old time, and a cancel says so", async () => {
    const id = await booked();
    await change(
      people.parent,
      "update app_public.lessons set scheduled_at = '2041-03-05T23:00:00Z' where id = $1",
      [id],
    );
    const moved = await delivered();
    expect(moved.emailed).toEqual(["helper", "student", "teacher"]);
    expect(moved.mail(people.student).options.subject).toBe("Lesson moved");
    expect(moved.mail(people.student).variables.rows).toEqual([
      { text: "Tue, Mar 5, 5:00 PM (was Mon, Mar 4, 4:00 PM) · 60 min · Online" },
    ]);

    await change(
      people.student,
      "update app_public.lessons set status = 'cancelled' where id = $1",
      [id],
    );
    const cancelled = await delivered();
    expect(cancelled.pushed).toEqual(["helper", "parent", "teacher"]);
    expect(cancelled.mail(people.parent).options.subject).toBe("Lesson cancelled for Sam");
  });

  test("deleting a scheduled lesson is a cancellation", async () => {
    const id = await booked();
    await change(people.teacher, "delete from app_public.lessons where id = $1", [id]);
    const got = await delivered();
    expect(got.mail(people.student).options.subject).toBe("Lesson cancelled");
  });

  test("lessons booked by one statement make one notice", async () => {
    await book(people.teacher, "2041-03-11T21:00:00Z", "2041-03-04T22:00:00Z");
    const got = await delivered();
    expect(got.mail(people.student).options.subject).toBe("2 lessons booked");
    expect(got.mail(people.student).variables.rows).toEqual([
      { text: "Mon, Mar 4, 4:00 PM · 60 min · Online" },
      { text: "Mon, Mar 11, 4:00 PM · 60 min · Online" },
    ]);
  });

  test("tells nobody of a completion, a past lesson, or a change that moves nothing", async () => {
    const id = await booked();
    const [past] = await book(null, "2001-03-04T22:00:00Z");
    for (const [statement, lesson] of [
      ["update app_public.lessons set gcal_event_id = 'evt-' || id where id = $1", id],
      [
        "update app_public.lessons set scheduled_at = scheduled_at + interval '0.4 second' where id = $1",
        id,
      ],
      ["update app_public.lessons set status = 'completed' where id = $1", id],
      ["delete from app_public.lessons where id = $1", id],
      ["update app_public.lessons set status = 'cancelled' where id = $1", past.id],
    ])
      await change(people.teacher, statement, [lesson]);
    expect(await takeJobs("lessons__notify_change", "student_id", [people.student.id])).toEqual([]);
  });

  test("each user's lesson-change settings pick their channels", async () => {
    await pool.query(
      "insert into app_public.notice_opt_outs (user_id, kind, channel) values ($1, 'lesson_change', 'email'), ($2, 'lesson_change', 'push'), ($3, 'message', 'email')",
      [people.student.id, people.parent.id, people.helper.id],
    );
    await book(people.teacher, "2041-03-04T22:00:00Z");
    const got = await delivered();
    expect(got.pushed).toEqual(["helper", "student"]);
    expect(got.emailed).toEqual(["helper", "parent"]);
  });

  test("a paid deposit's booking leaves out the payer, who has no session in the webhook", async () => {
    const hold = await pool.query(
      "insert into app_public.booking_holds (student_id, booked_by, scheduled_at, duration_minutes, location_type, deposit_cents, expires_at) values ($1, $2, '2041-04-01T15:00:00Z', 60, 'online', 2000, now() + interval '10 minutes') returning id",
      [people.student.id, people.parent.id],
    );
    await change(null, "select * from app_private.confirm_booking_hold($1, $2)", [
      hold.rows[0].id,
      `pi_${suffix()}`,
    ]);
    expect((await delivered()).emailed).toEqual(["helper", "student", "teacher"]);
  });

  test("generated monthly lessons leave out the staff member who asked for them", async () => {
    const rate = await pool.query(
      "insert into app_public.student_rates (student_id, rate_cents, lesson_duration_minutes, location_type, billing_model) values ($1, 5000, 60, 'online', 'monthly_prepaid') returning id",
      [people.student.id],
    );
    await pool.query(
      "insert into app_public.recurring_schedules (student_rate_id, day_of_week, local_start_time, timezone, starts_on) values ($1, 1, '16:00', 'America/Chicago', '2041-05-01')",
      [rate.rows[0].id],
    );
    await runJob("lessons__generate_prepaid_period", {
      studentId: people.student.id,
      billingMonth: "2041-05-01",
      actorId: people.teacher.id,
    });
    const got = await delivered();
    await pool.query("delete from app_public.lessons where student_id = $1", [people.student.id]);
    await pool.query("delete from app_public.student_rates where id = $1", [rate.rows[0].id]);
    expect(got.emailed).toEqual(["helper", "parent", "student"]);
    expect(got.mail(people.student).options.subject).toBe("4 lessons booked");
  });
});
