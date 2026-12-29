import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { sqlSession } from "./sqlSession.js";

/**
 * Booking at the studio's default rates (docs/design/paid-booking.md, "Price"). The defaults are
 * one row every booking reads, so each case sets it inside a transaction that rolls back, and no
 * other test file sees it.
 */

const db = sqlSession();

describe("studio default rates", () => {
  let freeMember: string;
  let stranger: string;
  let client: pg.PoolClient;

  beforeAll(async () => {
    freeMember = await db.createUser("student", "rate_free");
    await db.owner.query(`update app_public.users set role = null where id = $1`, [freeMember]);
    stranger = await db.createUser("student", "rate_stranger");
  });

  afterAll(async () => {
    await db.end();
  });

  /** Runs one case with a $45 online default, then undoes everything it did. */
  async function withDefaults(run: () => Promise<void>) {
    client = await db.owner.connect();
    try {
      await client.query("begin");
      await client.query(
        `insert into app_private.admin_settings (key, value) values ('default_rates', $1)
         on conflict (key) do update set value = excluded.value`,
        [
          JSON.stringify([
            { location_type: "online", rate_cents: 4500, lesson_duration_minutes: 60 },
          ]),
        ],
      );
      await run();
    } finally {
      await client.query("rollback");
      client.release();
    }
  }

  /**
   * Runs a statement with a person's session. The role stays the owner's, which cannot become the
   * visitor, so the functions and triggers see the person; row policies are E2E's to cover.
   */
  async function queryAs(userId: string, sql: string, params: unknown[] = []) {
    const session = await client.query<{ id: string }>(
      `insert into app_private.sessions (user_id) values ($1) returning id`,
      [userId],
    );
    await client.query("select set_config('my.session_id', $1, true)", [session.rows[0]!.id]);
    return (await client.query(sql, params)).rows;
  }

  const ratesAs = (userId: string, studentId: string) =>
    queryAs(
      userId,
      `select location_type, rate_cents, is_default from app_public.booking_rates($1)`,
      [studentId],
    );

  const hold = async (studentId: string) => {
    const rows = await queryAs(
      studentId,
      // The quoted columns are the database's to fill, whatever a client sends.
      `insert into app_public.booking_holds
         (student_id, scheduled_at, duration_minutes, location_type, deposit_cents, expires_at,
          quoted_rate_cents, quoted_rate_duration_minutes)
       values ($1, '2090-01-02T10:00Z', 60, 'online', 2000, now() + interval '31 minutes', 1, 30)
       returning id, quoted_rate_cents`,
      [studentId],
    );
    return rows[0] as { id: string; quoted_rate_cents: number | null };
  };

  const account = async (userId: string) =>
    (
      await client.query(
        `select u.role,
                array(select r.rate_cents from app_public.student_rates r
                       where r.student_id = u.id) as rates
           from app_public.users u where u.id = $1`,
        [userId],
      )
    ).rows[0];

  it("offers a free member the default, and nobody another person's prices", () =>
    withDefaults(async () => {
      expect(await ratesAs(freeMember, freeMember)).toEqual([
        { location_type: "online", rate_cents: 4500, is_default: true },
      ]);
      expect(await ratesAs(stranger, freeMember)).toEqual([]);
    }));

  it("puts a student's own rate ahead of the default", () =>
    withDefaults(async () => {
      await client.query(
        `insert into app_public.student_rates
           (student_id, rate_cents, lesson_duration_minutes, location_type)
         values ($1, 6000, 60, 'online')`,
        [stranger],
      );
      expect(await ratesAs(stranger, stranger)).toEqual([
        { location_type: "online", rate_cents: 6000, is_default: false },
      ]);
      // Another person reads none of it: the personal-rate branch checks who asks.
      expect(await ratesAs(freeMember, stranger)).toEqual([]);
    }));

  it("copies the quoted price and admits a free member only when the deposit is confirmed", () =>
    withDefaults(async () => {
      const held = await hold(freeMember);
      expect(held.quoted_rate_cents).toBe(4500);
      expect(await account(freeMember)).toEqual({ role: null, rates: [] });

      // A change of the default after the hold leaves the quoted price.
      await client.query(
        `update app_private.admin_settings
            set value = jsonb_set(value, '{0,rate_cents}', '9900') where key = 'default_rates'`,
      );
      await client.query(`select app_private.confirm_booking_hold($1, 'pi_test_quote')`, [held.id]);
      expect(await account(freeMember)).toEqual({ role: "student", rates: [4500] });
    }));

  it("makes a free member who adds a child a parent, and gives a parent no default", () =>
    withDefaults(async () => {
      const rows = await queryAs(freeMember, `select (app_public.add_my_child('Kid')).id as id`);
      expect((await account(freeMember)).role).toBe("parent");
      expect(await ratesAs(freeMember, rows[0]!.id)).toEqual([
        { location_type: "online", rate_cents: 4500, is_default: true },
      ]);
      // The lesson is the child's (ep-e06cf2): a parent booking for themselves gets no default.
      expect(await ratesAs(freeMember, freeMember)).toEqual([]);
    }));
});
