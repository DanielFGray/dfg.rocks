import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { Effect, Exit } from "effect";
import { Lessons } from "../services/lessons.js";
import { MyBills } from "../services/myBills.js";
import { withAuthContext } from "../visitor.js";
import { runApiEffect } from "./apiHandler.js";

// Account credit pays a booking's deposit (docs/design/paid-booking.md, "Credit pays the deposit").
// Every case checks that money is conserved: what the payer sees as available credit on My bills.

const runId = Math.random().toString(36).slice(2, 8);
let ownerPool: pg.Pool;
let adminSession = "";
let userCount = 0;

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

async function createUser(role: string): Promise<{ id: string; session: string }> {
  userCount += 1;
  const username = `creditdep_${runId}_${userCount}`;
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

/** A pay-per-lesson student who pays their own bills, with the given account credits. */
async function studentWithCredit(credits: Array<{ cents: number; expired?: boolean }>) {
  const student = await createUser("student");
  await ownerPool.query(
    `insert into app_public.student_rates
       (student_id, rate_cents, lesson_duration_minutes, location_type, billing_model)
     values ($1, 6000, 60, 'online', 'single_booking')`,
    [student.id],
  );
  for (const credit of credits) {
    await ownerPool.query(
      `insert into app_public.credits
         (payer_id, student_id, amount_cents, reason, created_by, created_at, expires_at)
       values ($1, $1, $2, 'Test credit', $1, now() - interval '2 days',
               case when $3 then now() - interval '1 day' end)`,
      [student.id, credit.cents, credit.expired ?? false],
    );
  }
  return student;
}

// Each booking takes its own hour, so no two overlap and none lands on another test's lesson.
let nextHour = 0;
const farSlot = () => {
  nextHour += 2;
  return new Date(Date.UTC(new Date().getUTCFullYear() + 3, 0, 1, nextHour));
};
/** Inside the 24-hour cancel window, at a whole minute a random distance away. */
const soonSlot = () =>
  new Date(Math.floor((Date.now() + (2 + Math.random() * 10) * 3_600_000) / 60_000) * 60_000);

const book = (session: string, studentId: string, scheduledAt: Date) =>
  runApiEffect(
    Lessons.use((lessons) =>
      lessons.bookLesson({
        userId: studentId,
        scheduledAt,
        durationMinutes: 60,
        locationType: "online",
      }),
    ).pipe(withAuthContext(session)),
  );

const availableCredit = async (session: string) =>
  (await runApiEffect(MyBills.use((myBills) => myBills.overview()).pipe(withAuthContext(session))))
    .balance.available_credit_cents;

async function bookedLesson(session: string, studentId: string, scheduledAt: Date) {
  const booking = await book(session, studentId, scheduledAt);
  if (booking._tag !== "Booked") throw new Error(`expected Booked, got ${booking._tag}`);
  return booking.lesson.id;
}

beforeAll(async () => {
  ownerPool = new pg.Pool({ connectionString: forceIpv4(requiredEnv("DATABASE_URL")) });
  adminSession = (await createUser("admin")).session;
});

afterAll(async () => {
  await ownerPool?.end();
});

describe("account credit pays the booking deposit", () => {
  it("books at once and spends the deposit from the credit", async () => {
    const student = await studentWithCredit([{ cents: 5000 }]);

    const lessonId = await bookedLesson(student.session, student.id, farSlot());

    expect(await availableCredit(student.session)).toBe(3000);
    const deposit = await ownerPool.query(
      `select d.status, d.amount_cents, d.stripe_payment_intent_id,
              (select coalesce(sum(s.amount_cents), 0)::int from app_public.credit_deposit_spends s
                where s.deposit_id = d.id) as spent_cents
         from app_public.lesson_deposits d where d.lesson_id = $1`,
      [lessonId],
    );
    expect(deposit.rows).toEqual([
      { status: "held", amount_cents: 2000, stripe_payment_intent_id: null, spent_cents: 2000 },
    ]);
    const holds = await ownerPool.query(
      `select 1 from app_public.booking_holds where student_id = $1`,
      [student.id],
    );
    expect(holds.rowCount).toBe(0);
  });

  it("applies the deposit to the bill at completion, and spends nothing more", async () => {
    const student = await studentWithCredit([{ cents: 5000 }]);
    const lessonId = await bookedLesson(student.session, student.id, farSlot());

    const lesson = await runApiEffect(
      Lessons.use((lessons) => lessons.completeLesson(lessonId)).pipe(
        withAuthContext(adminSession),
      ),
    );

    expect(lesson.remainder_due_cents).toBe(4000);
    expect(await availableCredit(student.session)).toBe(3000);
  });

  it("gives the whole credit back when the payer cancels in time", async () => {
    const student = await studentWithCredit([{ cents: 5000 }]);
    const lessonId = await bookedLesson(student.session, student.id, farSlot());

    await runApiEffect(
      Lessons.use((lessons) =>
        lessons.cancelMyLesson({ studentId: student.id, lessonId, reason: null }),
      ).pipe(withAuthContext(student.session)),
    );

    expect(await availableCredit(student.session)).toBe(5000);
  });

  it("lets the teacher keep the deposit when the payer cancels late", async () => {
    const student = await studentWithCredit([{ cents: 5000 }]);
    const lessonId = await bookedLesson(student.session, student.id, soonSlot());

    await runApiEffect(
      Lessons.use((lessons) =>
        lessons.cancelMyLesson({ studentId: student.id, lessonId, reason: null }),
      ).pipe(withAuthContext(student.session)),
    );

    expect(await availableCredit(student.session)).toBe(3000);
  });

  it("refuses a refund to a card that never paid the deposit", async () => {
    const student = await studentWithCredit([{ cents: 5000 }]);
    const lessonId = await bookedLesson(student.session, student.id, farSlot());

    const exit = await runApiEffect(
      Lessons.use((lessons) =>
        lessons.cancelLesson(lessonId, { reason: null, deposit: "card" }),
      ).pipe(withAuthContext(adminSession), Effect.exit),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(await availableCredit(student.session)).toBe(3000);
  });

  it("adds smaller credits together, spending the one that expires first", async () => {
    const student = await studentWithCredit([{ cents: 1500 }, { cents: 1500 }]);
    const soonest = await ownerPool.query(
      `update app_public.credits set expires_at = now() + interval '30 days'
        where id = (select id from app_public.credits where payer_id = $1 limit 1)
       returning id`,
      [student.id],
    );

    await bookedLesson(student.session, student.id, farSlot());

    expect(await availableCredit(student.session)).toBe(1000);
    const spent = await ownerPool.query(
      `select s.amount_cents from app_public.credit_deposit_spends s
         join app_public.credits c on c.id = s.credit_id
        where c.payer_id = $1 and c.id = $2`,
      [student.id, soonest.rows[0].id],
    );
    expect(spent.rows).toEqual([{ amount_cents: 1500 }]);
  });

  it("spends the family payer's credit when a child books, though the child cannot see it", async () => {
    const parent = await createUser("parent");
    const kid = await studentWithCredit([]);
    const family = await ownerPool.query(
      `insert into app_public.families (slug, name) values ($1, 'Credit Family') returning id`,
      [`credit-family-${runId}`],
    );
    await ownerPool.query(
      `insert into app_public.family_memberships (family_id, user_id, is_owner, is_billing_contact)
       values ($1, $2, true, true), ($1, $3, false, false)`,
      [family.rows[0].id, parent.id, kid.id],
    );
    await ownerPool.query(
      `insert into app_public.credits (payer_id, student_id, amount_cents, reason, created_by)
       values ($1, $2, 5000, 'Test credit', $1)`,
      [parent.id, kid.id],
    );

    await bookedLesson(kid.session, kid.id, farSlot());

    expect(await availableCredit(parent.session)).toBe(3000);
  });

  it("holds the slot for Checkout when the unexpired credit is too little", async () => {
    const student = await studentWithCredit([{ cents: 1500 }, { cents: 5000, expired: true }]);

    const booking = await book(student.session, student.id, farSlot());

    expect(booking._tag).toBe("Held");
    expect(await availableCredit(student.session)).toBe(1500);
  });
});
