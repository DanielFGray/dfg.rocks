import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { Lessons } from "../services/lessons.js";
import { withAuthContext } from "../visitor.js";
import { runApiEffect } from "./apiHandler.js";

const runId = Math.random().toString(36).slice(2, 8);
let ownerPool: pg.Pool;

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

beforeAll(() => {
  ownerPool = new pg.Pool({ connectionString: forceIpv4(requiredEnv("DATABASE_URL")) });
});

afterAll(async () => {
  await ownerPool?.end();
});

describe("lesson price", () => {
  async function price(rateCents: number, rateMinutes: number, minutes: number) {
    const result = await ownerPool.query(
      `select app_public.lesson_price_cents($1, $2, $3) as cents`,
      [rateCents, rateMinutes, minutes],
    );
    return result.rows[0].cents as number;
  }

  it("is the rate's price per minute times the length", async () => {
    expect(await price(6000, 60, 90)).toBe(9000);
    expect(await price(6000, 60, 45)).toBe(4500);
    expect(await price(3000, 30, 60)).toBe(6000);
  });

  it("rounds to the nearest cent, half a cent up", async () => {
    expect(await price(4999, 60, 45)).toBe(3749); // 3749.25
    expect(await price(3333, 60, 45)).toBe(2500); // 2499.75
    expect(await price(1, 60, 30)).toBe(1); // 0.5
  });
});

describe("booking options", () => {
  let studentId = "";
  let sessionId = "";

  beforeAll(async () => {
    const username = `price_student_${runId}`;
    const created = await ownerPool.query(
      `select id from app_private.really_create_user($1::citext, $1, null, true, $2::citext, $3)`,
      [username, `${username}@test.com`, `${username}123`],
    );
    studentId = created.rows[0].id;
    await ownerPool.query(`update app_public.users set role = 'student' where id = $1`, [
      studentId,
    ]);
    await ownerPool.query(
      `insert into app_public.student_rates
         (student_id, rate_cents, lesson_duration_minutes, location_type, billing_model)
       values ($1, 6000, 60, 'online', 'single_booking'),
              ($1, 3000, 30, 'studio', 'monthly_prepaid')`,
      [studentId],
    );
    const session = await ownerPool.query(
      `insert into app_private.sessions (user_id) values ($1) returning id`,
      [studentId],
    );
    sessionId = session.rows[0].id;
  });

  it("offers each place with a rate, with what each length adds to the bill", async () => {
    const options = await runApiEffect(
      Lessons.use((lessons) => lessons.bookingOptions(studentId)).pipe(withAuthContext(sessionId)),
    );

    // No rate for the teacher's or the student's travel, so neither is offered.
    expect(options).toEqual([
      {
        location_type: "studio",
        billing_model: "monthly_prepaid",
        // The plan covers 30 minutes; only the minutes over it cost more.
        lengths: [
          { minutes: 30, price_cents: 0 },
          { minutes: 45, price_cents: 1500 },
          { minutes: 60, price_cents: 3000 },
          { minutes: 90, price_cents: 6000 },
        ],
        // Away from the student's home, no mileage.
        mileage_cents: 0,
      },
      {
        location_type: "online",
        billing_model: "single_booking",
        lengths: [
          { minutes: 30, price_cents: 3000 },
          { minutes: 45, price_cents: 4500 },
          { minutes: 60, price_cents: 6000 },
          { minutes: 90, price_cents: 9000 },
        ],
        mileage_cents: 0,
      },
    ]);
  });
});
