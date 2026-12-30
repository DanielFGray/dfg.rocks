import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sqlSession, unique } from "./sqlSession.js";

/**
 * The admin's free-members list: what app_public.list_free_members shows for an account with no
 * role, and how app_public.admit_free_member admits one. The submission match is the stranger's
 * case: an address the visitor typed must match only a verified address.
 */

const db = sqlSession();

describe("free members list and admission", () => {
  let admin: string;
  let adminSession: string;

  beforeAll(async () => {
    admin = await db.createUser("admin");
    adminSession = await db.sessionFor(admin);
  });

  afterAll(async () => {
    await db.end();
  });

  async function freeMember(label = "free"): Promise<string> {
    const username = unique(label);
    const r = await db.owner.query<{ id: string }>(
      `select id from app_private.really_create_user($1::citext, $1, null, true, $2::citext, 'password123')`,
      [username, `${username.replace(/_/g, "-")}@test.com`],
    );
    return r.rows[0]!.id;
  }

  const emailOf = async (userId: string) => {
    const r = await db.owner.query<{ email: string }>(
      `select email from app_public.user_emails where user_id = $1`,
      [userId],
    );
    return r.rows[0]!.email;
  };

  const submit = (name: string, email: string) =>
    db.owner.query<{ id: string }>(
      `insert into app_public.contact_submissions (name, email, instrument, format)
       values ($1, $2, 'Drums', 'online') returning id`,
      [name, email],
    );

  const roleOf = async (userId: string) => {
    const r = await db.owner.query<{ role: string | null }>(
      `select role from app_public.users where id = $1`,
      [userId],
    );
    return r.rows[0]!.role;
  };

  async function family(): Promise<string> {
    const slug = unique("fm").replace(/_/g, "-");
    const r = await db.owner.query<{ id: string }>(
      `insert into app_public.families (slug, name) values ($1::citext, $1) returning id`,
      [slug],
    );
    return r.rows[0]!.id;
  }

  const list = (sessionId: string) =>
    db.asVisitor<Record<string, unknown>>(sessionId, `select * from app_public.list_free_members()`);

  it("lists only free members, with sign-up date, provider and last session", async () => {
    const id = await freeMember();
    const admitted = await db.createUser("student");
    await db.owner.query(`insert into app_private.sessions (user_id) values ($1)`, [id]);

    const rows = await list(adminSession);
    const member = rows.find((row) => row.id === id);
    expect(member).toBeDefined();
    expect(member!.provider).toBe("password");
    expect(member!.last_session_at).not.toBeNull();
    expect(member!.created_at).not.toBeNull();
    expect(member!.submissions).toEqual([]);
    // An admitted account is not on the list.
    expect(rows.find((row) => row.id === admitted)).toBeUndefined();
  });

  it("names the newest linked login the provider", async () => {
    const id = await freeMember();
    await db.owner.query(
      `insert into app_public.user_authentications (user_id, service, identifier)
       values ($1, 'google', $2)`,
      [id, unique("google-id")],
    );
    const rows = await list(adminSession);
    expect(rows.find((row) => row.id === id)!.provider).toBe("google");
  });

  it("matches a submission by lower(email) against a verified address", async () => {
    const id = await freeMember();
    const email = await emailOf(id);
    await submit("Mixed Case", email.toUpperCase());

    const rows = await list(adminSession);
    const submissions = rows.find((row) => row.id === id)!.submissions as Array<{
      id: string;
      name: string;
      email: string;
      is_read: boolean;
    }>;
    expect(submissions).toHaveLength(1);
    expect(submissions[0]!.name).toBe("Mixed Case");
    expect(submissions[0]!.email).toBe(email.toUpperCase());
    expect(submissions[0]!.is_read).toBe(false);
  });

  it("never matches an unverified address", async () => {
    const id = await freeMember();
    const email = await emailOf(id);
    // The address was verified once; the match must read what is verified now.
    await db.owner.query(
      `update app_public.user_emails set is_primary = false, is_verified = false where user_id = $1`,
      [id],
    );
    await submit("Unverified", email);
    // While the address is unverified, the submission does not match.
    expect(
      (await list(adminSession)).find((row) => row.id === id)!.submissions,
    ).toEqual([]);
    // Once it is verified again, the same submission matches.
    await db.owner.query(
      `update app_public.user_emails set is_verified = true, is_primary = true where user_id = $1`,
      [id],
    );
    const rows = await list(adminSession);
    expect((rows.find((row) => row.id === id)!.submissions as unknown[]).length).toBe(1);
  });

  it("refuses a non-staff caller", async () => {
    const freeSession = await db.sessionFor(await freeMember());
    await expect(list(freeSession)).rejects.toMatchObject({ code: "DNIED" });
    await expect(list(adminSession)).resolves.toBeDefined();
  });

  it("admits as a student or a parent, and keeps a role gained meanwhile", async () => {
    const id = await freeMember();
    const r = await db.asVisitor<{ id: string; role: string | null }>(
      adminSession,
      `select id, role from app_public.admit_free_member($1, 'parent')`,
      [id],
    );
    expect(r[0]!.role).toBe("parent");

    // A second admit is a no-op: the account keeps the role it holds.
    const again = await db.asVisitor<{ role: string | null }>(
      adminSession,
      `select role from app_public.admit_free_member($1, 'student')`,
      [id],
    );
    expect(again[0]!.role).toBe("parent");
  });

  it("refuses a non-admin caller and a teacher role", async () => {
    const id = await freeMember();
    const staffSession = await db.sessionFor(await db.createUser("teacher"));
    const strangerSession = await db.sessionFor(await freeMember("stranger"));
    await expect(
      db.asVisitor(staffSession, `select app_public.admit_free_member($1, 'student')`, [id]),
    ).rejects.toMatchObject({ code: "DNIED" });
    await expect(
      db.asVisitor(strangerSession, `select app_public.admit_free_member($1, 'student')`, [id]),
    ).rejects.toMatchObject({ code: "DNIED" });
    await expect(
      db.asVisitor(
        adminSession,
        `select app_public.admit_free_member($1, 'teacher')`,
        [id],
      ),
    ).rejects.toMatchObject({ code: "DNIED" });
    expect(
      (await db.owner.query<{ role: string | null }>(`select role from app_public.users where id = $1`, [id]))
        .rows[0]!.role,
    ).toBeNull();
  });

  it("refuses an unknown account", async () => {
    await expect(
      db.asVisitor(
        adminSession,
        `select app_public.admit_free_member(gen_random_uuid(), 'student')`,
        [],
      ),
    ).rejects.toMatchObject({ code: "NTFND" });
  });

  it("adds a free member to a family without admitting it", async () => {
    const familyId = await family();
    const owner = await db.createUser("parent");
    await db.owner.query(
      `insert into app_public.family_memberships (family_id, user_id, is_owner, is_billing_contact)
       values ($1, $2, true, true)`,
      [familyId, owner],
    );
    const id = await freeMember();

    await db.asVisitor(
      adminSession,
      `select app_public.add_family_member($1, $2)`,
      [id, familyId],
    );
    const memberships = await db.owner.query<{ user_id: string; is_owner: boolean; is_billing_contact: boolean }>(
      `select user_id, is_owner, is_billing_contact from app_public.family_memberships where family_id = $1`,
      [familyId],
    );
    expect(memberships.rows).toEqual(
      expect.arrayContaining([
        { user_id: owner, is_owner: true, is_billing_contact: true },
        { user_id: id, is_owner: false, is_billing_contact: false },
      ]),
    );
    expect(await roleOf(id)).toBeNull();
  });

  it("refuses a repeat add, an unknown account and a non-admin caller", async () => {
    const familyId = await family();
    const owner = await db.createUser("parent");
    await db.owner.query(
      `insert into app_public.family_memberships (family_id, user_id, is_owner, is_billing_contact)
       values ($1, $2, true, true)`,
      [familyId, owner],
    );
    const id = await freeMember();
    await db.asVisitor(adminSession, `select app_public.add_family_member($1, $2)`, [id, familyId]);

    await expect(
      db.asVisitor(adminSession, `select app_public.add_family_member($1, $2)`, [id, familyId]),
    ).rejects.toMatchObject({ code: "ISMBR" });
    await expect(
      db.asVisitor(
        adminSession,
        `select app_public.add_family_member(gen_random_uuid(), $1)`,
        [familyId],
      ),
    ).rejects.toMatchObject({ code: "NTFND" });
    const staffSession = await db.sessionFor(await db.createUser("teacher"));
    await expect(
      db.asVisitor(
        staffSession,
        `select app_public.add_family_member($1, $2)`,
        [id, familyId],
      ),
    ).rejects.toMatchObject({ code: "DNIED" });
  });
});
