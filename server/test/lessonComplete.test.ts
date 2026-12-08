import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { Lessons } from "../services/lessons.js";
import { withAuthContext } from "../visitor.js";
import { runApiEffect } from "./apiHandler.js";

const runId = Math.random().toString(36).slice(2, 8);
let ownerPool: pg.Pool;
let studentId = "";
let adminSession = "";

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

async function createUser(name: string, role: string): Promise<string> {
  const username = `complete_${name}_${runId}`;
  const created = await ownerPool.query(
    `select id from app_private.really_create_user($1::citext, $1, null, true, $2::citext, $3)`,
    [username, `${username}@test.com`, `${username}123`],
  );
  const id = created.rows[0].id as string;
  await ownerPool.query(`update app_public.users set role = $1 where id = $2`, [role, id]);
  return id;
}

// Each lesson takes its own hour, two years out, so no two overlap.
let nextHour = 0;
const slotStart = () => {
  nextHour += 2;
  return new Date(Date.UTC(new Date().getUTCFullYear() + 2, 0, 1, nextHour));
};

/** A paid pay-per-lesson booking, confirmed as the Stripe webhook confirms it. */
async function paidLesson(location: string, minutes: number): Promise<string> {
  const hold = await ownerPool.query(
    `insert into app_public.booking_holds
       (student_id, booked_by, scheduled_at, duration_minutes, location_type, deposit_cents, expires_at)
     values ($1, $1, $2, $3, $4, 2000, now() + interval '31 minutes')
     returning id`,
    [studentId, slotStart(), minutes, location],
  );
  const confirmed = await ownerPool.query(
    `select lesson_id from app_private.confirm_booking_hold($1, $2)`,
    [hold.rows[0].id, `pi_complete_${hold.rows[0].id}`],
  );
  return confirmed.rows[0].lesson_id as string;
}

const complete = (lessonId: string) =>
  runApiEffect(
    Lessons.use((lessons) => lessons.completeLesson(lessonId)).pipe(withAuthContext(adminSession)),
  );

async function billOf(lessonId: string) {
  const result = await ownerPool.query(
    `select b.status, b.total_cents,
            (select coalesce(sum(ca.amount_cents), 0)::int from app_public.credit_applications ca
              where ca.bill_id = b.id) as credited_cents
       from app_public.bill_line_items bli
       join app_public.bills b on b.id = bli.bill_id
      where bli.lesson_id = $1`,
    [lessonId],
  );
  return result.rows[0];
}

beforeAll(async () => {
  ownerPool = new pg.Pool({ connectionString: forceIpv4(requiredEnv("DATABASE_URL")) });
  studentId = await createUser("student", "student");
  const adminId = await createUser("admin", "admin");
  const session = await ownerPool.query(
    `insert into app_private.sessions (user_id) values ($1) returning id`,
    [adminId],
  );
  adminSession = session.rows[0].id;
  await ownerPool.query(
    `insert into app_public.student_rates
       (student_id, rate_cents, lesson_duration_minutes, location_type, billing_model)
     values ($1, 6000, 60, 'online', 'single_booking'),
            ($1, 3000, 60, 'studio', 'single_booking')`,
    [studentId],
  );
});

afterAll(async () => {
  await ownerPool?.end();
});

describe("completing a pay-per-lesson booking", () => {
  it("owes the lesson's price at its length, less the deposit", async () => {
    const lessonId = await paidLesson("online", 90);

    const lesson = await complete(lessonId);

    expect(lesson.remainder_due_cents).toBe(7000);
    expect(await billOf(lessonId)).toEqual({
      status: "issued",
      total_cents: 9000,
      credited_cents: 2000,
    });
  });

  it("leaves the part of the deposit a cheaper lesson does not use as credit", async () => {
    const lessonId = await paidLesson("studio", 30);

    const lesson = await complete(lessonId);

    expect(lesson.remainder_due_cents).toBe(0);
    expect(await billOf(lessonId)).toEqual({
      status: "paid",
      total_cents: 1500,
      credited_cents: 1500,
    });
    const left = await ownerPool.query(
      `select c.amount_cents - coalesce(sum(ca.amount_cents), 0)::int as left_cents
         from app_public.credits c
         left join app_public.credit_applications ca on ca.credit_id = c.id
        where c.student_id = $1 and c.reason like 'Captured deposit%'
        group by c.id, c.amount_cents
        order by left_cents desc
        limit 1`,
      [studentId],
    );
    expect(left.rows[0].left_cents).toBe(500);
  });
});
