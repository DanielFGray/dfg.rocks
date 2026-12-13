import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { BillingLedger } from "../services/billingLedger.js";
import { Lessons } from "../services/lessons.js";
import { withAuthContext } from "../visitor.js";
import { runApiEffect } from "./apiHandler.js";

const runId = Math.random().toString(36).slice(2, 8);
let ownerPool: pg.Pool;
let studentId = "";
/** A student on a monthly plan: 60-minute lessons, 6000 cents, at the studio and at home. */
let planStudentId = "";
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

/** A scheduled lesson with the mileage the booking priced; null is a home visit with unknown miles. */
async function scheduledLesson(
  student: string,
  location: string,
  minutes: number,
  mileageCents: number | null,
  at: Date = slotStart(),
): Promise<string> {
  const created = await ownerPool.query(
    `insert into app_public.lessons
       (student_id, scheduled_at, duration_minutes, location_type, status, mileage_cents)
     values ($1, $2, $3, $4, 'scheduled', 0)
     returning id`,
    [student, at, minutes, location],
  );
  const id = created.rows[0].id as string;
  if (mileageCents !== 0) {
    await ownerPool.query(`update app_public.lessons set mileage_cents = $2 where id = $1`, [
      id,
      mileageCents,
    ]);
  }
  return id;
}

const invoiceJobs = async (billId: string) =>
  (
    await ownerPool.query(
      `select j.payload from graphile_worker._private_jobs j
         join graphile_worker._private_tasks t on t.id = j.task_id
        where t.identifier = 'bills__email' and j.payload ->> 'bill_id' = $1`,
      [billId],
    )
  ).rows.map((row) => row.payload);

const bills = async (lessonId: string) =>
  (
    await ownerPool.query(
      `select b.id, b.status, b.total_cents,
              (select json_agg(json_build_array(bli.line_type, bli.description, bli.amount_cents)
                               order by bli.amount_cents desc)
                 from app_public.bill_line_items bli where bli.bill_id = b.id) as lines
         from app_public.bills b
        where b.id in (select bill_id from app_public.bill_line_items where lesson_id = $1)`,
      [lessonId],
    )
  ).rows;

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
            ($1, 3000, 60, 'studio', 'single_booking'),
            ($1, 6000, 60, 'in_person_teacher_travels', 'single_booking')`,
    [studentId],
  );
  planStudentId = await createUser("plan", "student");
  await ownerPool.query(
    `insert into app_public.student_rates
       (student_id, rate_cents, lesson_duration_minutes, location_type, billing_model)
     values ($1, 6000, 60, 'studio', 'monthly_prepaid'),
            ($1, 6000, 60, 'in_person_teacher_travels', 'monthly_prepaid')`,
    [planStudentId],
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

describe("the bill is made at completion", () => {
  it("is not made when the lesson is booked", async () => {
    const lessonId = await paidLesson("online", 60);

    expect(await bills(lessonId)).toEqual([]);
  });

  it("adds a home visit's mileage to a pay-per-lesson bill and queues one invoice email", async () => {
    const lessonId = await scheduledLesson(studentId, "in_person_teacher_travels", 60, 1250);

    const lesson = await complete(lessonId);

    const [bill] = await bills(lessonId);
    expect(bill).toMatchObject({ status: "issued", total_cents: 7250 });
    expect(bill.lines).toEqual([
      ["single_booking", "60-minute lesson", 6000],
      ["fee", "Mileage for the home visit", 1250],
    ]);
    expect(lesson.remainder_due_cents).toBe(7250);
    expect(await invoiceJobs(bill.id)).toEqual([{ bill_id: bill.id, kind: "invoice" }]);
  });

  it("queues no invoice email when the deposit pays the whole bill", async () => {
    const lessonId = await paidLesson("studio", 30);

    await complete(lessonId);

    const [bill] = await bills(lessonId);
    expect(bill.status).toBe("paid");
    expect(await invoiceJobs(bill.id)).toEqual([]);
  });

  it("refuses a home visit whose miles are unknown, and leaves the lesson scheduled", async () => {
    const lessonId = await scheduledLesson(studentId, "in_person_teacher_travels", 60, null);

    await expect(complete(lessonId)).rejects.toThrow(/Set the student's miles first/);

    const lesson = await ownerPool.query(`select status from app_public.lessons where id = $1`, [
      lessonId,
    ]);
    expect(lesson.rows[0].status).toBe("scheduled");
    expect(await bills(lessonId)).toEqual([]);
  });

  it("bills a monthly-plan lesson only for its minutes beyond the plan's length", async () => {
    const within = await scheduledLesson(planStudentId, "studio", 60, 0);
    const longer = await scheduledLesson(planStudentId, "studio", 90, 0);

    await complete(within);
    await complete(longer);

    expect(await bills(within)).toEqual([]);
    const [bill] = await bills(longer);
    expect(bill).toMatchObject({ status: "issued", total_cents: 3000 });
    expect(bill.lines).toEqual([["single_booking", "30 minutes beyond the plan's length", 3000]]);
  });

  it("bills a monthly-plan home visit's mileage, with or without extra minutes", async () => {
    const mileageOnly = await scheduledLesson(planStudentId, "in_person_teacher_travels", 60, 800);
    const both = await scheduledLesson(planStudentId, "in_person_teacher_travels", 90, 800);

    await complete(mileageOnly);
    await complete(both);

    expect((await bills(mileageOnly))[0]).toMatchObject({ total_cents: 800 });
    expect((await bills(both))[0]).toMatchObject({ total_cents: 3800 });
  });

  it("prices the extra minutes at the plan rate in effect on the lesson's date", async () => {
    const student = await createUser("history", "student");
    const rate = await ownerPool.query(
      `insert into app_public.student_rates
         (student_id, rate_cents, lesson_duration_minutes, location_type, billing_model)
       values ($1, 8000, 60, 'studio', 'monthly_prepaid') returning id`,
      [student],
    );
    // The plan cost 3000 for 60 minutes through 2021; today's 8000 would price the 30 extra at 4000.
    await ownerPool.query(
      `update app_public.student_rate_history
          set rate_cents = 3000, effective_from = '2020-01-01', effective_until = '2021-12-31'
        where student_rate_id = $1`,
      [rate.rows[0].id],
    );
    const lessonId = await scheduledLesson(
      student,
      "studio",
      90,
      0,
      new Date("2021-06-15T18:00:00Z"),
    );

    await complete(lessonId);

    expect((await bills(lessonId))[0]).toMatchObject({ total_cents: 1500 });
  });

  it("makes one bill when two staff complete one lesson at once", async () => {
    const lessonId = await scheduledLesson(studentId, "online", 60, 0);

    const results = await Promise.allSettled([complete(lessonId), complete(lessonId)]);

    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    const made = await bills(lessonId);
    expect(made).toHaveLength(1);
    expect(await invoiceJobs(made[0].id)).toHaveLength(1);
  });

  // The completion path serializes on the lesson row; this holds the lock open so a second
  // transaction must wait for it, then returns the first one's bill.
  it("makes a second billing transaction wait for the first and return the same bill", async () => {
    const lessonId = await scheduledLesson(studentId, "online", 60, 0);
    await ownerPool.query(`update app_public.lessons set status = 'completed' where id = $1`, [
      lessonId,
    ]);
    const first = await ownerPool.connect();
    const second = await ownerPool.connect();
    const bill = async (client: pg.PoolClient) => {
      await client.query("begin");
      await client.query("select set_config('my.session_id', $1, true)", [adminSession]);
      return () => client.query(`select app_public.bill_completed_lesson($1) as id`, [lessonId]);
    };
    try {
      const billFirst = await bill(first);
      const billSecond = await bill(second);
      const firstId = (await billFirst()).rows[0].id;
      const pending = billSecond();
      const state = await Promise.race([
        pending.then(() => "returned"),
        new Promise((resolve) => setTimeout(() => resolve("waiting"), 300)),
      ]);
      expect(state).toBe("waiting");
      await first.query("commit");
      expect((await pending).rows[0].id).toBe(firstId);
      await second.query("commit");
    } finally {
      first.release();
      second.release();
    }
    expect(await bills(lessonId)).toHaveLength(1);
  });
});

describe("a lesson booked before bills moved to completion", () => {
  /** The state the old booking left: an issued bill for the price alone, and a held deposit. */
  async function bookedUnderTheOldRule(): Promise<{ lessonId: string; billId: string }> {
    const lessonId = await scheduledLesson(studentId, "online", 60, 0);
    const bill = await ownerPool.query(
      `insert into app_public.bills
         (payer_id, bill_number, status, billing_period_start, billing_period_end, due_date,
          subtotal_cents, total_cents, issued_at)
       values ($1, app_public.next_bill_number(), 'issued', current_date, current_date,
               current_date, 6000, 6000, now())
       returning id`,
      [studentId],
    );
    await ownerPool.query(
      `insert into app_public.bill_line_items
         (bill_id, student_id, line_type, description, quantity, unit_price_cents, amount_cents, lesson_id)
       values ($1, $2, 'single_booking', '60-minute lesson', 1, 6000, 6000, $3)`,
      [bill.rows[0].id, studentId, lessonId],
    );
    await ownerPool.query(
      `insert into app_public.lesson_deposits (lesson_id, amount_cents, status)
       values ($1, 2000, 'held')`,
      [lessonId],
    );
    return { lessonId, billId: bill.rows[0].id };
  }

  it("applies the deposit to its existing bill instead of billing the lesson again", async () => {
    const { lessonId, billId } = await bookedUnderTheOldRule();

    const lesson = await complete(lessonId);

    const made = await bills(lessonId);
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ id: billId, status: "issued", total_cents: 6000 });
    expect(lesson.remainder_due_cents).toBe(4000);
    const deposit = await ownerPool.query(
      `select status from app_public.lesson_deposits where lesson_id = $1`,
      [lessonId],
    );
    expect(deposit.rows).toEqual([{ status: "captured" }]);
    const credited = await ownerPool.query(
      `select coalesce(sum(amount_cents), 0)::int as cents from app_public.credit_applications
        where bill_id = $1`,
      [billId],
    );
    expect(credited.rows[0].cents).toBe(2000);
    expect(await invoiceJobs(billId)).toEqual([{ bill_id: billId, kind: "invoice" }]);
  });

  it("cancels its bill when staff cancel the lesson", async () => {
    const { lessonId, billId } = await bookedUnderTheOldRule();

    await runApiEffect(
      Lessons.use((lessons) =>
        lessons.cancelLesson(lessonId, { reason: null, deposit: "credit" }),
      ).pipe(withAuthContext(adminSession)),
    );

    const bill = await ownerPool.query(`select status from app_public.bills where id = $1`, [
      billId,
    ]);
    expect(bill.rows).toEqual([{ status: "cancelled" }]);
  });
});

describe("the month's lesson bills", () => {
  const month = () => `${new Date().getUTCFullYear() + 2}-01-01`;
  const listed = async (lessonId: string) =>
    (
      await runApiEffect(
        BillingLedger.use((ledger) => ledger.listLessonBills(month())).pipe(
          withAuthContext(adminSession),
        ),
      )
    ).filter((row) => row.lesson_id === lessonId);

  it("lists a price-plus-mileage bill once", async () => {
    const lessonId = await scheduledLesson(studentId, "in_person_teacher_travels", 60, 1250);
    await complete(lessonId);

    const rows = await listed(lessonId);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ total_cents: 7250, outstanding_cents: 7250 });
  });

  it("lists a monthly-plan bill that is mileage alone", async () => {
    const lessonId = await scheduledLesson(planStudentId, "in_person_teacher_travels", 60, 800);
    await complete(lessonId);

    expect(await listed(lessonId)).toHaveLength(1);
  });
});
