// @ts-check
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createECDH, randomBytes } from "node:crypto";
import { Effect } from "effect";
import ece from "http_ece";
import pg from "pg";
import { WorkerJobs } from "../worker.ts";
import { jobRun, workerTestRuntime } from "./jobs.ts";
import { testDatabaseEnv } from "../../scripts/testDatabase.ts";
import { Push } from "../../server/services/push.ts";
import { PushFake } from "../../server/services/pushFake.ts";

// Message notices: a message queues messages__notify, which queues, per user told about it, a
// messages__push job and one delayed messages__email_unread job that emails the unread messages.

const runtime = workerTestRuntime();
const pool = new pg.Pool({ connectionString: testDatabaseEnv().DATABASE_URL });
const suffix = () => crypto.randomUUID().replaceAll("-", "").slice(0, 10);
/** @type {string[]} */
const userIds = [];

/** @type {{ teacher: string, parent: string, student: string, studentEmail: string, parentEmail: string }} */
let family;

/** Makes a verified user with a primary email and the given role. */
async function user(/** @type {string} */ name, /** @type {string} */ role) {
  const email = `notice-${suffix()}@example.invalid`;
  const created = await pool.query(
    "select id from app_private.really_create_user($1::citext, $2, null, true, $3::citext, 'testpass')",
    [`notice_${suffix()}`, name, email],
  );
  const id = created.rows[0].id;
  userIds.push(id);
  await pool.query("update app_public.users set role = $2 where id = $1", [id, role]);
  return { id, email };
}

beforeAll(async () => {
  const teacher = await user("Teacher Tess", "admin");
  const parent = await user("Parent Pat", "parent");
  const student = await user("Sam", "student");
  const familyRow = await pool.query(
    "insert into app_public.families (slug, name) values ($1, 'Notice family') returning id",
    [`notice-${suffix()}`],
  );
  await pool.query(
    "insert into app_public.family_memberships (family_id, user_id, is_owner, is_billing_contact) values ($1, $2, true, true), ($1, $3, false, false)",
    [familyRow.rows[0].id, parent.id, student.id],
  );
  family = {
    teacher: teacher.id,
    parent: parent.id,
    student: student.id,
    studentEmail: student.email,
    parentEmail: parent.email,
  };
});

afterAll(async () => {
  await pool.query(
    "delete from graphile_worker._private_jobs jobs using graphile_worker._private_tasks tasks where tasks.id = jobs.task_id and tasks.identifier like 'messages__%' and (jobs.payload ->> 'user_id' = any($1) or jobs.payload ->> 'id' in (select id::text from app_public.messages where sender_id = any($1::uuid[]) or recipient_id = any($1::uuid[])))",
    [userIds],
  );
  await pool.query("delete from app_public.users where id = any($1)", [userIds]);
  await runtime.dispose();
  await pool.end();
});

/** Saves a message, as the API does, and runs the messages__notify job its trigger queued. */
async function send(
  /** @type {string} */ from,
  /** @type {string} */ to,
  /** @type {string} */ body,
) {
  const saved = await pool.query(
    "insert into app_public.messages (sender_id, recipient_id, body) values ($1, $2, $3) returning id",
    [from, to, body],
  );
  const id = saved.rows[0].id;
  const queued = await pool.query(
    "delete from graphile_worker._private_jobs jobs using graphile_worker._private_tasks tasks where tasks.id = jobs.task_id and tasks.identifier = 'messages__notify' and jobs.payload ->> 'id' = $1 returning jobs.id",
    [id],
  );
  expect(queued.rows).toHaveLength(1);
  await runJob("messages__notify", { id });
  return id;
}

/** The queued messages__email_unread jobs of `userId`. */
async function emailJobs(/** @type {string} */ userId) {
  const jobs = await pool.query(
    "select jobs.run_at from graphile_worker._private_jobs jobs join graphile_worker._private_tasks tasks on tasks.id = jobs.task_id where tasks.identifier = 'messages__email_unread' and jobs.payload ->> 'user_id' = $1",
    [userId],
  );
  return jobs.rows;
}

/** Runs the queued email of `userId`, as graphile would when it is due, and returns the mails it queued. */
async function emailUnread(/** @type {string} */ userId, /** @type {string} */ address) {
  await pool.query(
    "delete from graphile_worker._private_jobs jobs using graphile_worker._private_tasks tasks where tasks.id = jobs.task_id and tasks.identifier = 'messages__email_unread' and jobs.payload ->> 'user_id' = $1",
    [userId],
  );
  await runJob("messages__email_unread", { user_id: userId });
  const sent = await pool.query(
    "delete from graphile_worker._private_jobs jobs using graphile_worker._private_tasks tasks where tasks.id = jobs.task_id and tasks.identifier = 'send_email' and jobs.payload -> 'options' ->> 'to' = $1 returning jobs.payload",
    [address],
  );
  return sent.rows.map((row) => row.payload);
}

async function runJob(
  /** @type {"messages__notify" | "messages__email_unread" | "messages__push"} */ name,
  /** @type {unknown} */ payload,
) {
  await runtime.runPromise(
    WorkerJobs.use((jobs) => Effect.promise(() => jobs[name](payload, jobRun(name)))),
  );
}

describe("message notices", () => {
  test("a burst of messages to a student queues one email each for the student and parent, timed from the first", async () => {
    await send(family.teacher, family.student, "Bring your sticks");
    const [first] = await emailJobs(family.student);
    await send(family.teacher, family.student, "And the practice pad");

    const studentJobs = await emailJobs(family.student);
    expect(studentJobs).toHaveLength(1);
    expect(studentJobs[0].run_at).toEqual(first.run_at);
    expect(first.run_at.getTime() - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(await emailJobs(family.parent)).toHaveLength(1);
    expect(await emailJobs(family.teacher)).toEqual([]);

    const [mail, ...rest] = await emailUnread(family.student, family.studentEmail);
    expect(rest).toEqual([]);
    expect(mail.template).toBe("unread_messages.mjml");
    expect(mail.options.subject).toBe("2 new messages from Teacher Tess");
    expect(
      mail.variables.rows.map((/** @type {any} */ row) => [row.from, row.to, row.body]),
    ).toEqual([
      ["Teacher Tess", "", "Bring your sticks"],
      ["Teacher Tess", "", "And the practice pad"],
    ]);

    // The parent's email names the child each message was for.
    const [parentMail] = await emailUnread(family.parent, family.parentEmail);
    expect(parentMail.variables.rows.map((/** @type {any} */ row) => row.to)).toEqual([
      "Sam",
      "Sam",
    ]);

    // A second run covers nothing new, so it sends nothing.
    expect(await emailUnread(family.student, family.studentEmail)).toEqual([]);
  });

  test("the email's unsubscribe link and one-click headers carry the user's notice token", async () => {
    await send(family.teacher, family.student, "Lesson moved to 4pm");
    const [mail] = await emailUnread(family.student, family.studentEmail);
    const token = (
      await pool.query("select notice_token from app_private.user_secrets where user_id = $1", [
        family.student,
      ])
    ).rows[0].notice_token;

    const link = new URL(mail.variables.unsubscribeLink);
    expect(link.pathname).toBe("/unsubscribe");
    expect(Object.fromEntries(link.searchParams)).toEqual({
      user: family.student,
      kind: "message",
      channel: "email",
      token,
    });
    expect(mail.options.headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    const oneClick = new URL(mail.options.headers["List-Unsubscribe"].slice(1, -1));
    expect(oneClick.pathname).toBe("/api/notices/unsubscribe");
    expect(oneClick.search).toBe(link.search);
  });

  test("sends nothing when the messages were read before the email was due", async () => {
    const id = await send(family.teacher, family.student, "See you Tuesday");
    await pool.query("update app_public.messages set is_read = true where id = $1", [id]);
    expect(await emailUnread(family.student, family.studentEmail)).toEqual([]);
  });

  test("sends nothing to a user who turned message email off", async () => {
    await send(family.teacher, family.parent, "About Sam's recital");
    await pool.query(
      "insert into app_public.notice_opt_outs (user_id, kind, channel) values ($1, 'message', 'email')",
      [family.parent],
    );
    expect(await emailUnread(family.parent, family.parentEmail)).toEqual([]);
  });

  test("leaves out messages sent before the account's message email started", async () => {
    // A user no earlier test emailed, so only the account's own start limits the email.
    const reader = await user("Olive", "student");
    await pool.query(
      "insert into app_public.messages (sender_id, recipient_id, body, created_at) values ($1, $2, 'Old news', now() - interval '1 day')",
      [family.teacher, reader.id],
    );
    await send(family.teacher, reader.id, "Fresh news");
    const [mail] = await emailUnread(reader.id, reader.email);
    expect(mail.variables.rows.map((/** @type {any} */ row) => row.body)).toEqual(["Fresh news"]);
  });
});

/** A browser of `userId` that turned push on: a live session, and a subscription with device keys. */
async function browser(/** @type {string} */ userId, endpointPath = `/fcm/send/${suffix()}`) {
  const session = await pool.query(
    "insert into app_private.sessions (user_id) values ($1) returning id",
    [userId],
  );
  const device = createECDH("prime256v1");
  device.generateKeys();
  const auth = randomBytes(16).toString("base64url");
  const endpoint = `https://fcm.googleapis.com${endpointPath}`;
  await runtime.runPromise(
    Push.use((push) =>
      push.saveSubscription(session.rows[0].id, {
        endpoint,
        keys: { p256dh: device.getPublicKey().toString("base64url"), auth },
      }),
    ),
  );
  return { sessionId: session.rows[0].id, endpoint, device, auth };
}

/** Runs the queued messages__push jobs of message `id` and returns what reached the push service. */
async function pushes(/** @type {string} */ id) {
  const queued = await pool.query(
    "delete from graphile_worker._private_jobs jobs using graphile_worker._private_tasks tasks where tasks.id = jobs.task_id and tasks.identifier = 'messages__push' and jobs.payload ->> 'id' = $1 returning jobs.payload",
    [id],
  );
  for (const { payload } of queued.rows) await runJob("messages__push", payload);
  return runtime.runPromise(PushFake.use((fake) => fake.received));
}

/** Decrypts a push with the device's own keys, as its browser would. */
function read(
  /** @type {{ body: Uint8Array }} */ push,
  /** @type {{ device: import("node:crypto").ECDH, auth: string }} */ target,
) {
  const plain = ece.decrypt(Buffer.from(push.body), {
    version: "aes128gcm",
    privateKey: target.device,
    authSecret: target.auth,
  });
  return JSON.parse(plain.toString("utf8"));
}

describe("message push", () => {
  beforeEach(async () => {
    await runtime.runPromise(PushFake.use((fake) => fake.reset));
    await pool.query("delete from app_private.sessions where user_id = any($1)", [userIds]);
    await pool.query("delete from app_public.notice_opt_outs where user_id = any($1)", [userIds]);
  });

  test("pushes at once to every browser of the student and their parent, readable by each", async () => {
    const phone = await browser(family.student);
    const laptop = await browser(family.student);
    const parentPhone = await browser(family.parent);
    const id = await send(family.teacher, family.student, "Bring your sticks");

    const received = await pushes(id);
    expect(received.map((push) => push.endpoint).sort()).toEqual(
      [phone.endpoint, laptop.endpoint, parentPhone.endpoint].sort(),
    );
    const toPhone = received.find((push) => push.endpoint === phone.endpoint);
    expect(read(toPhone, phone)).toEqual({
      title: "Teacher Tess",
      body: "Bring your sticks",
      tag: `message-${id}`,
      path: "/messages",
    });
    const toParent = received.find((push) => push.endpoint === parentPhone.endpoint);
    expect(read(toParent, parentPhone).title).toBe("Teacher Tess to Sam");
    expect(toPhone.headers.authorization).toStartWith("vapid t=");
  });

  test("sends nothing while the user has a focused tab, and again once it loses focus", async () => {
    const phone = await browser(family.student);
    const desk = await browser(family.student);
    const report = (/** @type {boolean} */ focused, tab = "tab-1") =>
      runtime.runPromise(Push.use((push) => push.reportFocus(desk.sessionId, { tab, focused })));

    await report(true);
    expect(await pushes(await send(family.teacher, family.student, "Are you there?"))).toEqual([]);

    // A late blur from another tab does not clear the focused tab's focus.
    await report(false, "tab-2");
    expect(await pushes(await send(family.teacher, family.student, "Still there?"))).toEqual([]);

    await report(false);
    const received = await pushes(await send(family.teacher, family.student, "Gone now"));
    expect(received.map((push) => push.endpoint).sort()).toEqual(
      [phone.endpoint, desk.endpoint].sort(),
    );
  });

  test("deletes a subscription the push service says is gone", async () => {
    const gone = await browser(family.student, `/fcm/send/gone-${suffix()}`);
    await pushes(await send(family.teacher, family.student, "Hello?"));
    const left = await pool.query(
      "select 1 from app_private.push_subscriptions where endpoint = $1",
      [gone.endpoint],
    );
    expect(left.rows).toEqual([]);
  });

  test("sends nothing to a user who turned message push off, or to a signed-out browser", async () => {
    await browser(family.student);
    await pool.query(
      "insert into app_public.notice_opt_outs (user_id, kind, channel) values ($1, 'message', 'push')",
      [family.student],
    );
    expect(await pushes(await send(family.teacher, family.student, "Muted"))).toEqual([]);

    // Signing out deletes the session, and the subscription with it.
    const parentPhone = await browser(family.parent);
    await pool.query("delete from app_private.sessions where id = $1", [parentPhone.sessionId]);
    expect(await pushes(await send(family.teacher, family.parent, "Signed out"))).toEqual([]);
  });

  test("sends nothing to a subscription made with another site's key, as in a copy of this database", async () => {
    const phone = await browser(family.student);
    await pool.query(
      "insert into app_private.push_keys (site_url, public_key, private_key) values ('https://copy.example.com', 'k', 'k') on conflict do nothing",
    );
    await pool.query(
      "update app_private.push_subscriptions set site_url = 'https://copy.example.com' where endpoint = $1",
      [phone.endpoint],
    );
    expect(await pushes(await send(family.teacher, family.student, "Wrong site"))).toEqual([]);
    await pool.query("delete from app_private.push_keys where site_url = 'https://copy.example.com'");
  });

  test("refuses a subscription that is not on a known push service", async () => {
    const session = await pool.query(
      "insert into app_private.sessions (user_id) values ($1) returning id",
      [family.student],
    );
    const result = await runtime.runPromise(
      Push.use((push) =>
        push
          .saveSubscription(session.rows[0].id, {
            endpoint: "https://internal.example.com/push",
            keys: { p256dh: "p", auth: "a" },
          })
          .pipe(Effect.flip),
      ),
    );
    expect(result._tag).toBe("Denied");
  });
});
