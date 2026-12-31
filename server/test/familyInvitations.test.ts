import { it, expect, describe, beforeAll, afterAll } from "vitest";
import { sqlSession, unique } from "./sqlSession.js";

/**
 * app_public.invite_to_family and the answers to it: the account exists when the invite is
 * sent, and the person is in the family only after they join. The pages are covered in
 * e2e/invitations.spec.ts.
 */

const db = sqlSession();

const address = () => `${unique("fam-invite")}@test.local`;

afterAll(db.end, 30_000);

describe("family invitations", () => {
  let owner: { id: string; session: string };
  let familyId: string;

  beforeAll(async () => {
    const id = await db.createUser("parent");
    owner = { id, session: await db.sessionFor(id) };
    const family = await db.owner.query<{ id: string }>(
      `insert into app_public.families (slug, name) values ($1, 'Offer Family') returning id`,
      [unique("offer-family").replace(/_/g, "-")],
    );
    familyId = family.rows[0]!.id;
    await db.owner.query(
      `insert into app_public.family_memberships (family_id, user_id, is_owner, is_billing_contact)
       values ($1, $2, true, true)`,
      [familyId, id],
    );
  }, 120_000);

  const invite = (email: string) =>
    db.asVisitor(owner.session, `select app_public.invite_to_family($1, 'Co Parent', $2::citext)`, [
      familyId,
      email,
    ]);

  const accountFor = async (email: string) =>
    (
      await db.owner.query<{ id: string; role: string }>(
        `select u.id, u.role from app_public.users u
           join app_public.user_emails e on e.user_id = u.id where e.email = $1::citext`,
        [email],
      )
    ).rows;

  const isMember = async (userId: string) =>
    (
      await db.owner.query(
        `select 1 from app_public.family_memberships where family_id = $1 and user_id = $2`,
        [familyId, userId],
      )
    ).rowCount === 1;

  /** Follows the emailed login link, then answers as that account. */
  async function claimed(userId: string) {
    await db.owner.query(
      `select app_private.claim_account_invitation(i.id, s.verification_token)
         from app_public.family_invitations i
         join app_public.user_emails e on e.user_id = i.user_id
         join app_private.user_email_secrets s on s.user_email_id = e.id
        where i.user_id = $1 and i.family_id is null`,
      [userId],
    );
    return db.sessionFor(userId);
  }

  const requests = (session: string) =>
    db.asVisitor<{ id: string; family_name: string }>(
      session,
      `select id, family_name from app_public.my_join_requests()`,
    );

  const familiesSeen = (session: string) =>
    db.asVisitor(session, `select id from app_public.families where id = $1`, [familyId]);

  it("creates a parent account on send, which joins only when it says so", async () => {
    const email = address();
    await invite(email);
    const [account] = await accountFor(email);
    expect(account).toMatchObject({ role: "parent" });
    expect(await isMember(account!.id)).toBe(false);

    const session = await claimed(account!.id);
    const [request, ...rest] = await requests(session);
    expect(rest).toEqual([]);
    expect(request!.family_name).toBe("Offer Family");
    expect(await familiesSeen(session)).toEqual([]);

    await db.asVisitor(session, `select app_public.accept_invitation_to_family($1)`, [request!.id]);
    expect(await isMember(account!.id)).toBe(true);
    expect(await requests(session)).toEqual([]);
  });

  it("leaves the person out when they decline, and only they can decline", async () => {
    const email = address();
    await invite(email);
    const [account] = await accountFor(email);
    const session = await claimed(account!.id);
    const [request] = await requests(session);

    await expect(
      db.asVisitor(owner.session, `select app_public.decline_family_invitation($1)`, [request!.id]),
    ).rejects.toMatchObject({ code: "NTFND" });
    await db.asVisitor(session, `select app_public.decline_family_invitation($1)`, [request!.id]);

    expect(await requests(session)).toEqual([]);
    expect(await isMember(account!.id)).toBe(false);
  });

  it("asks an existing account, which keeps its role, and holds one offer per person", async () => {
    const email = address();
    const userId = await db.createUser("student");
    await db.owner.query(
      `insert into app_public.user_emails (user_id, email, is_verified) values ($1, $2, true)`,
      [userId, email],
    );
    await invite(email);
    await invite(email);
    expect(await accountFor(email)).toEqual([{ id: userId, role: "student" }]);
    expect(await isMember(userId)).toBe(false);

    const session = await db.sessionFor(userId);
    const [request, ...rest] = await requests(session);
    expect(rest).toEqual([]);
    await db.asVisitor(session, `select app_public.accept_invitation_to_family($1)`, [request!.id]);
    expect(await isMember(userId)).toBe(true);
    await expect(invite(email)).rejects.toMatchObject({ code: "ISMBR" });
  });

  it("answers a blank name the same whether or not the address has an account", async () => {
    const taken = address();
    const userId = await db.createUser("parent");
    await db.owner.query(
      `insert into app_public.user_emails (user_id, email, is_verified) values ($1, $2, true)`,
      [userId, taken],
    );

    for (const name of ["", " ", "\t\n"]) {
      for (const email of [taken, address()]) {
        await expect(
          db.asVisitor(owner.session, `select app_public.invite_to_family($1, $2, $3::citext)`, [
            familyId,
            name,
            email,
          ]),
        ).rejects.toMatchObject({ code: "DNIED" });
      }
    }
  });

  it("refuses to join an account that has not verified the invited address", async () => {
    const email = address();
    const userId = await db.createUser("parent");
    await db.owner.query(
      `insert into app_public.user_emails (user_id, email) values ($1, $2)`,
      [userId, email],
    );
    await invite(email);
    const session = await db.sessionFor(userId);
    const [request] = await requests(session);

    await expect(
      db.asVisitor(session, `select app_public.accept_invitation_to_family($1)`, [request!.id]),
    ).rejects.toMatchObject({ code: "DNIED" });
    expect(await isMember(userId)).toBe(false);
  });
});
