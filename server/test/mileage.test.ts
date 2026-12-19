import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { Effect, Exit } from "effect";
import { Lessons } from "../services/lessons.js";
import { withAuthContext } from "../visitor.js";
import { runApiEffect } from "./apiHandler.js";

// Mileage on home visits (docs/design/paid-booking.md, "Mileage"). The settings are global, so
// this file saves the ones it found and puts them back; no other unit test books a home visit.

const runId = Math.random().toString(36).slice(2, 8);
const home = "in_person_teacher_travels";
let ownerPool: pg.Pool;
let savedSettings: unknown = null;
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

const query = <T = Record<string, unknown>>(text: string, values: unknown[] = []) =>
  ownerPool.query(text, values).then((result) => result.rows as T[]);

async function setSettings(homeBase: string) {
  await query(
    `insert into app_private.admin_settings (key, value) values ('mileage_settings', $1)
     on conflict (key) do update set value = excluded.value`,
    [
      JSON.stringify({
        home_base_address: homeBase,
        free_radius_miles: 10,
        rate_per_mile_cents: 70,
      }),
    ],
  );
}

/**
 * A student with a monthly-plan and a pay-per-lesson rate at home, and, when roundTripMiles is
 * given, an address whose miles the job has stored (undefined: no address; null: still pending).
 */
async function student(roundTripMiles?: number | null) {
  userCount += 1;
  const username = `mileage_${runId}_${userCount}`;
  const [{ id }] = await query<{ id: string }>(
    `select id from app_private.really_create_user($1::citext, $1, null, true, $2::citext, $3)`,
    [username, `${username}@test.com`, `${username}123`],
  );
  await query(`update app_public.users set role = 'student' where id = $1`, [id]);
  const [{ id: session }] = await query<{ id: string }>(
    `insert into app_private.sessions (user_id) values ($1) returning id`,
    [id],
  );
  const [{ id: rateId }] = await query<{ id: string }>(
    `insert into app_public.student_rates
       (student_id, rate_cents, lesson_duration_minutes, location_type, billing_model)
     values ($1, 6000, 60, $2, 'monthly_prepaid'), ($1, 6000, 60, 'online', 'single_booking')
     returning id`,
    [id, home],
  );
  if (roundTripMiles !== undefined) {
    await query(
      `insert into app_public.home_addresses (student_id, address) values ($1, '1 Test St')`,
      [id],
    );
    if (roundTripMiles !== null) await storeMiles(id, roundTripMiles);
  }
  return { id, session, rateId };
}

/** What the miles job does when OpenRouteService answers. */
const storeMiles = (studentId: string, miles: number) =>
  query(
    `update app_public.home_addresses set round_trip_miles = $2, miles_status = 'ready'
      where student_id = $1`,
    [studentId, miles],
  );

let nextHour = 0;
const slot = () => {
  nextHour += 2;
  return new Date(Date.UTC(new Date().getUTCFullYear() + 4, 0, 1, nextHour));
};

const book = (who: { id: string; session: string }, locationType: string) =>
  runApiEffect(
    Lessons.use((lessons) =>
      lessons.bookLesson({
        userId: who.id,
        scheduledAt: slot(),
        durationMinutes: 60,
        locationType: locationType as "online",
      }),
    ).pipe(withAuthContext(who.session), Effect.exit),
  );

const lessonMileage = async (lessonId: string) =>
  (
    await query<{ mileage_cents: number | null }>(
      `select mileage_cents from app_public.lessons where id = $1`,
      [lessonId],
    )
  )[0].mileage_cents;

async function bookedMileage(who: { id: string; session: string }) {
  const exit = await book(who, home);
  if (!Exit.isSuccess(exit) || exit.value._tag !== "Booked") throw new Error("expected Booked");
  return lessonMileage(exit.value.lesson.id);
}

beforeAll(async () => {
  ownerPool = new pg.Pool({ connectionString: forceIpv4(requiredEnv("DATABASE_URL")) });
  const [found] = await query<{ value: unknown }>(
    `select value from app_private.admin_settings where key = 'mileage_settings'`,
  );
  savedSettings = found?.value ?? null;
  await setSettings("1 Example Plaza");
});

afterAll(async () => {
  if (savedSettings === null) {
    await query(`delete from app_private.admin_settings where key = 'mileage_settings'`);
  } else {
    await query(`update app_private.admin_settings set value = $1 where key = 'mileage_settings'`, [
      JSON.stringify(savedSettings),
    ]);
  }
  await ownerPool?.end();
});

describe("the mileage charge", () => {
  const charge = async (roundTrip: number, freeRadius = 10, rate = 70) =>
    (
      await query<{ cents: number }>(`select app_public.mileage_cents($1, $2, $3) as cents`, [
        roundTrip,
        freeRadius,
        rate,
      ])
    )[0].cents;

  it("charges nothing inside the free radius, and at its edge", async () => {
    expect(await charge(4)).toBe(0);
    expect(await charge(10)).toBe(0);
  });

  it("charges only the miles beyond the free radius", async () => {
    expect(await charge(30)).toBe(1400);
    expect(await charge(10.1)).toBe(7);
  });

  it("rounds a half cent up", async () => {
    // 0.5 mi over at 5 cents is 2.5 cents; 0.3 mi over at 5 cents is 1.5 cents.
    expect(await charge(10.5, 10, 5)).toBe(3);
    expect(await charge(10.3, 10, 5)).toBe(2);
  });

  it("is exact where floating point is not", async () => {
    // 0.3 - 0.1 is 0.19999999999999998 in floating point.
    expect(await charge(0.3, 0.1, 100)).toBe(20);
  });

  it("charges nothing at a zero rate and everything past a zero radius", async () => {
    expect(await charge(50, 10, 0)).toBe(0);
    expect(await charge(5, 0, 100)).toBe(500);
  });
});

describe("a home visit's mileage", () => {
  it("is written only by the database's own code, never by a signed-in account", async () => {
    const [grants] = await query<{ insert: boolean; update: boolean }>(
      `select has_column_privilege($1, 'app_public.lessons', 'mileage_cents', 'INSERT') as insert,
              has_column_privilege($1, 'app_public.lessons', 'mileage_cents', 'UPDATE') as update`,
      [requiredEnv("DATABASE_VISITOR")],
    );
    expect(grants).toEqual({ insert: false, update: false });
  });

  it("is copied onto the lesson when it is booked", async () => {
    // 40 round-trip miles, 30 past the free radius, at 70 cents.
    expect(await bookedMileage(await student(40))).toBe(2100);
  });

  it("is nothing inside the free radius, and nothing away from home", async () => {
    expect(await bookedMileage(await student(8))).toBe(0);
    const away = await student(40);
    const exit = await book(away, "online");
    if (!Exit.isSuccess(exit) || exit.value._tag !== "Held") throw new Error("expected Held");
    const [{ mileage_cents }] = await query<{ mileage_cents: number }>(
      `select mileage_cents from app_public.booking_holds where id = $1`,
      [exit.value.hold.id],
    );
    expect(mileage_cents).toBe(0);
  });

  it("uses staff's miles over the computed ones, even zero", async () => {
    const who = await student(40);
    await query(`update app_public.home_addresses set miles_override = 0 where student_id = $1`, [
      who.id,
    ]);
    expect(await bookedMileage(who)).toBe(0);
  });

  it("refuses the booking while the miles are not known", async () => {
    for (const who of [await student(), await student(null)]) {
      const exit = await book(who, home);
      expect(Exit.isFailure(exit)).toBe(true);
      expect(String(exit)).toContain("driving distance");
    }
  });

  it("does not change when the address's miles change later", async () => {
    const who = await student(40);
    const exit = await book(who, home);
    if (!Exit.isSuccess(exit) || exit.value._tag !== "Booked") throw new Error("expected Booked");
    await storeMiles(who.id, 60);
    expect(await lessonMileage(exit.value.lesson.id)).toBe(2100);
  });

  it("is priced again when staff move the lesson to or from the home", async () => {
    const who = await student(40);
    const [{ id }] = await query<{ id: string }>(
      `insert into app_public.lessons (student_id, scheduled_at, duration_minutes, location_type, status)
       values ($1, $2, 60, 'online', 'scheduled') returning id`,
      [who.id, slot()],
    );
    expect(await lessonMileage(id)).toBe(0);
    await query(`update app_public.lessons set location_type = $2 where id = $1`, [id, home]);
    expect(await lessonMileage(id)).toBe(2100);
    await query(`update app_public.lessons set location_type = 'online' where id = $1`, [id]);
    expect(await lessonMileage(id)).toBe(0);
  });

  it("is nothing while mileage is not set up", async () => {
    await setSettings("");
    try {
      expect(await bookedMileage(await student())).toBe(0);
    } finally {
      await setSettings("1 Example Plaza");
    }
  });
});

describe("a paid booking's mileage", () => {
  const payPerLessonAtHome = (studentId: string) =>
    query(
      `update app_public.student_rates set billing_model = 'single_booking'
        where student_id = $1 and location_type = $2`,
      [studentId, home],
    );

  it("refuses to hold the slot while the miles are not known", async () => {
    const who = await student(null);
    await payPerLessonAtHome(who.id);

    const exit = await book(who, home);

    expect(String(exit)).toContain("driving distance");
  });

  it("is carried to the lesson when account credit pays the deposit", async () => {
    const who = await student(40);
    await payPerLessonAtHome(who.id);
    await query(
      `insert into app_public.credits (payer_id, student_id, amount_cents, reason, created_by)
       values ($1, $1, 2000, 'Test credit', $1)`,
      [who.id],
    );

    expect(await bookedMileage(who)).toBe(2100);
  });

  it("is priced when the slot is held, and the confirmed lesson keeps that price", async () => {
    const who = await student(40);
    await payPerLessonAtHome(who.id);
    const exit = await book(who, home);
    if (!Exit.isSuccess(exit) || exit.value._tag !== "Held") throw new Error("expected Held");
    await storeMiles(who.id, 60);

    const [{ lesson_id }] = await query<{ lesson_id: string }>(
      `select lesson_id from app_private.confirm_booking_hold($1, $2)`,
      [exit.value.hold.id, `pi_mileage_${exit.value.hold.id}`],
    );

    expect(await lessonMileage(lesson_id)).toBe(2100);
  });
});

describe("a recurring home visit's mileage", () => {
  async function recurringLesson(who: { id: string; rateId: string }) {
    const [{ id: scheduleId }] = await query<{ id: string }>(
      `insert into app_public.recurring_schedules (student_rate_id, day_of_week, local_start_time, starts_on)
       values ($1, 1, '10:00', current_date) returning id`,
      [who.rateId],
    );
    const at = slot();
    const [{ id }] = await query<{ id: string }>(
      `insert into app_public.lessons
         (student_id, scheduled_at, duration_minutes, location_type, recurring_schedule_id, recurrence_date)
       values ($1, $2::timestamptz, 60, $3, $4, $2::timestamptz::date) returning id`,
      [who.id, at, home, scheduleId],
    );
    return id;
  }

  it("is made unknown while the miles are not known, and filled in once they are", async () => {
    const who = await student(null);
    const lessonId = await recurringLesson(who);
    expect(await lessonMileage(lessonId)).toBeNull();

    await storeMiles(who.id, 40);

    expect(await lessonMileage(lessonId)).toBe(2100);
  });

  it("is filled in by staff's miles when the address could not be found", async () => {
    const who = await student(null);
    await query(
      `update app_public.home_addresses set miles_status = 'failed' where student_id = $1`,
      [who.id],
    );
    const lessonId = await recurringLesson(who);

    await query(`update app_public.home_addresses set miles_override = 20 where student_id = $1`, [
      who.id,
    ]);

    expect(await lessonMileage(lessonId)).toBe(700);
  });
});
