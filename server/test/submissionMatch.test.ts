import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { Practice } from "../services/practice.js";
import { withAuthContext } from "../visitor.js";
import { runApiEffect } from "./apiHandler.js";

/**
 * The account a contact submission is shown against (Practice.listSubmissions). The submission's
 * address is free text a visitor typed, so it may name an account only through an address that is
 * verified now: an unverified address matches no one, and a submission is listed once.
 */

const runId = Math.random().toString(36).slice(2, 8);
let ownerPool: pg.Pool;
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

beforeAll(async () => {
  ownerPool = new pg.Pool({ connectionString: forceIpv4(requiredEnv("DATABASE_URL")) });
  const created = await ownerPool.query<{ id: string }>(
    `select id from app_private.really_create_user($1::citext, $1, null, true, $2::citext, $3)`,
    [`matchadmin_${runId}`, `matchadmin-${runId}@test.com`, "matchadmin123"],
  );
  const id = created.rows[0]!.id;
  await ownerPool.query(`update app_public.users set role = 'admin' where id = $1`, [id]);
  adminSession = (
    await ownerPool.query<{ id: string }>(
      `insert into app_private.sessions (user_id) values ($1) returning id`,
      [id],
    )
  ).rows[0]!.id;
});

afterAll(async () => {
  await ownerPool.end();
});

/** The result's rows, in the multiplicity the query produced. */
const listSubmissions = () =>
  runApiEffect(
    Practice.use((practice) =>
      practice.listSubmissions(500, 0).pipe(withAuthContext(adminSession)),
    ),
  );

describe("the submission's matched account", () => {
  let holder: string;
  let holderVerified: string;
  let secondUser: string;
  let sameAddressUnverified: string;
  let holderUnverifiedSecond: string;

  beforeAll(async () => {
    // A second account holds the shared address unverified first, so the member can verify it.
    secondUser = (
      await ownerPool.query<{ id: string }>(
        `select id from app_private.really_create_user($1::citext, $1, null, false, null, $2)`,
        [`matchsecond_${runId}`, "matchsecond123"],
      )
    ).rows[0]!.id;
    await ownerPool.query(
      `insert into app_public.user_emails (user_id, email) values ($1, $2::citext)`,
      [secondUser, `match-holder-${runId}@test.com`],
    );
    sameAddressUnverified = (
      await ownerPool.query<{ email: string }>(
        `select email from app_public.user_emails where user_id = $1`,
        [secondUser],
      )
    ).rows[0]!.email;

    // A member whose email is verified...
    holder = (
      await ownerPool.query<{ id: string }>(
        `select id from app_private.really_create_user($1::citext, $1, null, true, $2::citext, $3)`,
        [`matchholder_${runId}`, sameAddressUnverified, "matchholder123"],
      )
    ).rows[0]!.id;
    holderVerified = `match-holder-${runId}@test.com`;

    // The member also holds a second address nobody verified.
    holderUnverifiedSecond = `match-second-${runId}@test.com`;
    await ownerPool.query(
      `insert into app_public.user_emails (user_id, email) values ($1, $2::citext)`,
      [holder, holderUnverifiedSecond],
    );

    for (const email of [holderVerified.toUpperCase(), holderUnverifiedSecond]) {
      await ownerPool.query(
        `insert into app_public.contact_submissions (name, email, instrument, format)
         values ('Match Inquirer', $1, 'Drums', 'online')`,
        [email],
      );
    }
  });

  const rowsFor = async (email: string) =>
    (await listSubmissions()).filter((row) => row.email.toLowerCase() === email.toLowerCase());

  it("names the account whose verified address the submission matches", async () => {
    const rows = await rowsFor(holderVerified);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.account_id).toBe(holder);
    expect(rows[0]!.account_username).toBe(`matchholder_${runId}`);
  });

  it("lists the submission once, though an unverified copy of the address exists", async () => {
    // The multiplicity of the result itself: a join that matches both the verified address and
    // its unverified copy lists this submission twice.
    const rows = await rowsFor(holderVerified);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.account_id).toBe(holder);
  });

  it("never matches an address nobody verified", async () => {
    const rows = await rowsFor(holderUnverifiedSecond);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.account_id).toBeNull();
    expect(rows[0]!.account_username).toBeNull();
  });
});
