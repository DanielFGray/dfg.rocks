import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sqlSession, unique } from "./sqlSession.js";

/**
 * A free member (users.role is null): how an account starts, what admits it, and what it may
 * not do while it has no role.
 */

const db = sqlSession();

describe("free members and admission", () => {
  let admin: string;
  let student: string;
  let course: string;

  beforeAll(async () => {
    admin = await db.createUser("admin");
    student = await db.createUser("student");
    course = (
      await db.owner.query<{ id: string }>(
        `insert into app_public.courses (title, instrument) values ($1, 'Drums') returning id`,
        [unique("Admission course")],
      )
    ).rows[0]!.id;
  });

  afterAll(async () => {
    await db.end();
  });

  async function freeMember(): Promise<string> {
    const username = unique("free");
    const r = await db.owner.query<{ id: string }>(
      `select id from app_private.really_create_user($1::citext, $1, null, true, $2::citext, 'password123')`,
      [username, `${username.replace(/_/g, "-")}@test.com`],
    );
    return r.rows[0]!.id;
  }

  async function roleOf(userId: string): Promise<string | null> {
    const r = await db.owner.query<{ role: string | null }>(
      `select role from app_public.users where id = $1`,
      [userId],
    );
    return r.rows[0]!.role;
  }

  async function family(): Promise<string> {
    const slug = unique("adm").replace(/_/g, "-");
    const r = await db.owner.query<{ id: string }>(
      `insert into app_public.families (slug, name) values ($1::citext, $1) returning id`,
      [slug],
    );
    return r.rows[0]!.id;
  }

  async function invite(familyId: string, userId: string, role: string): Promise<string> {
    const r = await db.owner.query<{ id: string }>(
      `insert into app_public.family_invitations (family_id, user_id, invited_role)
       values ($1, $2, $3) returning id`,
      [familyId, userId, role],
    );
    return r.rows[0]!.id;
  }

  const addRate = (studentId: string) =>
    db.owner.query(
      `insert into app_public.student_rates (student_id, rate_cents, lesson_duration_minutes, location_type)
       values ($1, 4000, 30, 'online')`,
      [studentId],
    );

  const admit = (userId: string, role?: string) =>
    role === undefined
      ? db.owner.query(`select app_private.admit_user($1)`, [userId])
      : db.owner.query(`select app_private.admit_user($1, $2::app_public.user_role)`, [
          userId,
          role,
        ]);

  it("registers a Google sign-up with no role", async () => {
    const identifier = unique("google");
    const r = await db.owner.query<{ role: string | null }>(
      `select role from app_private.link_or_register_user(null, 'google', $1, $2::json, '{}'::json)`,
      [
        identifier,
        JSON.stringify({
          name: identifier,
          email: `${identifier.replace(/_/g, "-")}@test.com`,
          email_verified: true,
        }),
      ],
    );
    expect(r.rows[0]!.role).toBeNull();
  });

  it("admit_user gives a role once and then leaves it alone", async () => {
    const id = await freeMember();
    await admit(id);
    expect(await roleOf(id)).toBe("student");
    await admit(id, "parent");
    expect(await roleOf(id)).toBe("student");
  });

  it("a lesson rate admits its student and schedules the testimonial prompt", async () => {
    const id = await freeMember();
    await addRate(id);
    expect(await roleOf(id)).toBe("student");
    const prompt = await db.owner.query<{ at: Date | null }>(
      `select testimonial_next_prompt_at as at from app_private.user_secrets where user_id = $1`,
      [id],
    );
    expect(prompt.rows[0]!.at).not.toBeNull();
  });

  it("an enrollment admits its student and keeps a role that is already set", async () => {
    const id = await freeMember();
    const parent = await db.createUser("parent");
    for (const userId of [id, parent]) {
      await db.owner.query(
        `insert into app_public.enrollments (student_id, course_id) values ($1, $2)`,
        [userId, course],
      );
    }
    expect(await roleOf(id)).toBe("student");
    expect(await roleOf(parent)).toBe("parent");
  });

  it("accepting a family invitation admits with the invited role", async () => {
    const familyId = await family();
    const parent = await freeMember();
    const child = await freeMember();

    for (const [userId, role] of [
      [parent, "parent"],
      [child, "student"],
    ] as const) {
      const invitation = await invite(familyId, userId, role);
      await db.asVisitor(
        await db.sessionFor(userId),
        `select app_public.accept_invitation_to_family($1)`,
        [invitation],
      );
      expect(await roleOf(userId)).toBe(role);
    }

    const members = await db.owner.query(
      `select user_id, is_owner, is_billing_contact from app_public.family_memberships
        where family_id = $1`,
      [familyId],
    );
    expect(members.rows).toEqual(
      expect.arrayContaining([
        { user_id: parent, is_owner: true, is_billing_contact: true },
        { user_id: child, is_owner: false, is_billing_contact: false },
      ]),
    );
  });

  it("refuses to admit a member of two families as a student", async () => {
    const id = await freeMember();
    for (const familyId of [await family(), await family()]) {
      await db.owner.query(
        `insert into app_public.family_memberships (family_id, user_id) values ($1, $2)`,
        [familyId, id],
      );
    }
    await expect(admit(id)).rejects.toMatchObject({ code: "DNIED" });
    expect(await roleOf(id)).toBeNull();
  });

  it("limits a free member to itself, staff and messages to staff", async () => {
    const id = await freeMember();
    const session = await db.sessionFor(id);

    const seen = await db.asVisitor<{ id: string }>(
      session,
      `select id from app_public.users where id = any($1)`,
      [[id, admin, student]],
    );
    expect(seen.map((row) => row.id).sort()).toEqual([id, admin].sort());

    const message = `insert into app_public.messages (sender_id, recipient_id, body) values ($1, $2, 'hi')`;
    await db.asVisitor(session, message, [id, admin]);
    await expect(db.asVisitor(session, message, [id, student])).rejects.toMatchObject({
      code: "42501",
    });
    await expect(
      db.asVisitor(
        session,
        `insert into app_public.lessons (student_id, scheduled_at, duration_minutes, location_type, status)
         values ($1, now() + interval '30 days', 30, 'online', 'scheduled')`,
        [id],
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      db.asVisitor(session, `select app_public.create_family('free-fam', 'Free Family')`),
    ).rejects.toMatchObject({ code: "DNIED" });
  });

  // Each function refuses with `if ... is not true`: a null role makes the plain comparison null,
  // which `if not (...)` would let through.
  it("refuses a free member the functions that act on another student", async () => {
    const session = await db.sessionFor(await freeMember());
    const lesson = (
      await db.owner.query<{ id: string }>(
        `insert into app_public.lessons (student_id, scheduled_at, duration_minutes, location_type, status)
         values ($1, now() + interval '40 days', 30, 'online', 'scheduled') returning id`,
        [student],
      )
    ).rows[0]!.id;

    for (const [call, params, code] of [
      [`select app_public.home_visit_mileage_cents($1)`, [student], "NTFND"],
      [`select app_public.settle_single_booking_cancellation($1, 100)`, [lesson], "42501"],
      [`select * from app_public.settle_lesson_deposit($1, 'credit')`, [lesson], "42501"],
      [`select app_public.enqueue_prepaid_lesson_generation($1)`, [lesson], "42501"],
    ] as const) {
      await expect(db.asVisitor(session, call, [...params]), call).rejects.toMatchObject({ code });
    }
  });
});
