import { runPlatform, testClient } from "./framework.js";
import { insertSubscription } from "./subscriptionRow.js";
import { it, expect, describe, beforeAll, afterAll, vi } from "@effect/vitest";
import * as FileSystem from "effect/FileSystem";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpBody from "effect/http/HttpBody";
import * as Cookies from "effect/http/Cookies";
import { Effect, Layer, Option, Stream } from "effect";

import pg from "pg";
import { runWorkerJob } from "../../worker/test/jobs.js";
import { Storage } from "../services/storage.js";
import { withAuthContext } from "../visitor.js";
import type { MonthlyPaymentStatus } from "../../shared/schemas.js";

let testDb: pg.Pool;
let adminCookie: string;
let studentCookie: string;
let studentId: string;
let rt: ReturnType<typeof testClient>;

const testApplePrivateKey = "-----BEGIN PRIVATE KEY-----\\nAQAB\\n-----END PRIVATE KEY-----";

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing env: ${name}`);
  return value;
}

function forceIpv4(urlString: string): string {
  const url = new URL(urlString);
  if (url.hostname === "localhost" || url.hostname === "::1") url.hostname = "127.0.0.1";
  return url.toString();
}

const TEST_ROOT_URL = "http://127.0.0.1:3000";
// The server's VITE_ROOT_URL. It differs from TEST_ROOT_URL as it does in production, where
// Traefik ends TLS and the app receives plain-HTTP requests: OAuth redirect URIs must come from
// this value, not from the request.
const CONFIGURED_ROOT_URL = "https://dfg.test";
type TitledItem = { title: string };
type SubmissionSummary = {
  id: string;
  email: string;
  is_read: boolean;
  spam_reason: string | null;
};
type StudentSummary = { username: string };

function makeTestRequest(
  method: "GET" | "POST" | "PATCH" | "DELETE" | "PUT",
  path: string,
  opts: { body?: unknown; cookie?: string; csrf?: boolean } = {},
): HttpClientRequest.HttpClientRequest {
  const headers: Record<string, string> = {};
  if (opts.csrf !== false) headers["X-Requested-With"] = "dfg";
  if (opts.cookie) headers["Cookie"] = `session=${opts.cookie}`;

  const url = `${TEST_ROOT_URL}${path}`;
  const body: HttpBody.HttpBody | undefined =
    opts.body instanceof FormData
      ? HttpBody.formData(opts.body)
      : opts.body !== undefined
        ? HttpBody.text(JSON.stringify(opts.body), "application/json")
        : undefined;

  return HttpClientRequest.make(method)(url, { headers, body });
}

function getCookie(res: HttpClientResponse.HttpClientResponse): string | null {
  return Option.getOrElse(Cookies.getValue(res.cookies, "session"), () => null);
}

function hasCookie(res: HttpClientResponse.HttpClientResponse, name: string): boolean {
  return Option.isSome(Cookies.getValue(res.cookies, name));
}

function cookieIdFromToken(token: string): string {
  return token.split(".")[0] ?? "";
}

function reqEffect(
  method: "GET" | "POST" | "PATCH" | "DELETE" | "PUT",
  path: string,
  opts: { body?: unknown; cookie?: string; csrf?: boolean } = {},
) {
  return Effect.tryPromise(() => rt.request(makeTestRequest(method, path, opts)));
}

function resJson(res: HttpClientResponse.HttpClientResponse): Effect.Effect<any, Error> {
  return res.json;
}

describe("DFG Portal API", () => {
  beforeAll(async () => {
    const dbUrl = forceIpv4(requiredEnv("DATABASE_URL"));
    const authDbUrl = forceIpv4(requiredEnv("AUTH_DATABASE_URL"));
    const adminEmail = process.env.ADMIN_EMAIL || "admin@test.com";
    const childEnv = Object.fromEntries(
      Object.entries({
        ...process.env,
        DATABASE_URL: dbUrl,
        AUTH_DATABASE_URL: authDbUrl,
        NOCONFIRM: "1",
        NODE_ENV: "test",
        PORT: "0",
        VITE_ROOT_URL: CONFIGURED_ROOT_URL,
        ADMIN_EMAIL: adminEmail,
        GOOGLE_CALENDAR_CLIENT_ID: process.env.GOOGLE_CALENDAR_CLIENT_ID || "gcal-client-id",
        GOOGLE_CALENDAR_CLIENT_SECRET:
          process.env.GOOGLE_CALENDAR_CLIENT_SECRET || "gcal-client-secret",
        GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID || "google-client-id",
        GOOGLE_CLIENT_SECRET: process.env.GOOGLE_CLIENT_SECRET || "google-client-secret",
        APPLE_CLIENT_ID: process.env.APPLE_CLIENT_ID || "apple-client-id",
        APPLE_TEAM_ID: process.env.APPLE_TEAM_ID || "apple-team-id",
        APPLE_KEY_ID: process.env.APPLE_KEY_ID || "apple-key-id",
        APPLE_PRIVATE_KEY: process.env.APPLE_PRIVATE_KEY || testApplePrivateKey,
      }).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
    Object.assign(process.env, childEnv);

    await runPlatform(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.makeDirectory("generated", { recursive: true });
      }),
    );

    vi.resetModules();

    testDb = new pg.Pool({ connectionString: dbUrl });
    const adminResult = await testDb.query(
      `select * from app_private.really_create_user($1::citext, $2, null, true, $3::citext, $4)`,
      ["admin", "Test Admin", "admin@test.com", "admin123"],
    );
    await testDb.query(`update app_public.users set role = 'admin' where id = $1`, [
      adminResult.rows[0].id,
    ]);

    const { handleApiRequest } = await import("./apiHandler.js");

    const httpClient = HttpClient.make((request, url, _signal, _fiber) =>
      Effect.tryPromise({
        try: async () => {
          let body: globalThis.BodyInit | undefined = undefined;
          switch (request.body._tag) {
            case "Raw":
            case "Uint8Array":
              body = request.body.body as any;
              break;
            case "FormData":
              body = request.body.formData;
              break;
          }
          const res = await handleApiRequest(
            new Request(url, { method: request.method, headers: request.headers, body }),
          );
          return HttpClientResponse.fromWeb(request, res);
        },
        catch: (cause) =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause }),
          }),
      }),
    );

    rt = testClient(httpClient);

    const adminLoginRes = await runPlatform(
      reqEffect("POST", "/api/login", {
        body: { id: "admin", password: "admin123" },
      }),
    );
    adminCookie = getCookie(adminLoginRes)!;
    if (!adminCookie)
      throw new Error(
        `Admin login failed (${adminLoginRes.status}): ${await rt.text(adminLoginRes)}`,
      );

    const studentResult = await testDb.query(
      `select * from app_private.really_create_user($1::citext, $2, null, true, $3::citext, $4)`,
      ["student1", "Test Student", "student1@test.com", "student123"],
    );
    studentId = studentResult.rows[0].id;
    await testDb.query(`select app_private.admit_user($1)`, [studentId]);

    const studentLoginRes = await runPlatform(
      reqEffect("POST", "/api/login", {
        body: { id: "student1", password: "student123" },
      }),
    );
    studentCookie = getCookie(studentLoginRes)!;
    if (!studentCookie)
      throw new Error(
        `Student login failed (${studentLoginRes.status}): ${await rt.text(studentLoginRes)}`,
      );
  }, 120_000);

  afterAll(async () => {
    await testDb?.end();
  }, 30_000);

  it.effect(
    "public: health check and contact form",
    Effect.fnUntraced(function* () {
      const health = yield* reqEffect("GET", "/healthz");
      expect(health.status).toBe(200);
      expect(yield* resJson(health)).toEqual({ status: "ok", commit: expect.any(String) });

      const contact = yield* reqEffect("POST", "/api/contact", {
        body: {
          name: "Jane Doe",
          email: "jane@example.com",
          contact_methods: ["email"],
          instrument: "piano",
          format: "in-person",
          message: "Looking for lessons",
        },
      });
      expect(contact.status).toBe(200);
      expect(yield* resJson(contact)).toEqual({ success: true });

      const emailJobs = yield* Effect.tryPromise(() =>
        testDb.query(
          `select jobs.payload
             from graphile_worker._private_jobs jobs
             join graphile_worker._private_tasks tasks on tasks.id = jobs.task_id
             where tasks.identifier = 'send_email'
               and jobs.payload ->> 'template' = 'contact_submission.mjml'
               and jobs.payload -> 'variables' ->> 'email' = $1`,
          ["jane@example.com"],
        ),
      );
      expect(emailJobs.rows).toHaveLength(1);

      const spam = yield* reqEffect("POST", "/api/contact", {
        body: {
          name: "Bot",
          email: "bot@spam.com",
          contact_methods: ["email"],
          instrument: "guitar",
          format: "online",
          website: "http://spam.com",
        },
      });
      expect(spam.status).toBe(400);
    }),
  );

  it.effect(
    "auth: login, password flows",
    Effect.fnUntraced(function* () {
      const loginRes = yield* reqEffect("POST", "/api/login", {
        body: { id: "student1", password: "student123" },
      });
      expect(loginRes.status).toBe(200);
      studentCookie = getCookie(loginRes)!;
      expect(studentCookie).toBeTruthy();

      const me = yield* reqEffect("GET", "/api/me", { cookie: studentCookie });
      expect(me.status).toBe(200);
      expect((yield* resJson(me)).user.username).toBe("student1");

      const logout = yield* reqEffect("POST", "/api/logout", { cookie: studentCookie });
      expect(logout.status).toBe(200);

      const login2 = yield* reqEffect("POST", "/api/login", {
        body: { id: "student1", password: "student123" },
      });
      studentCookie = getCookie(login2)!;

      const forgotRes = yield* reqEffect("POST", "/api/forgot-password", {
        body: { email: "student1@test.com" },
      });
      expect(forgotRes.status).toBe(200);

      const { rows } = yield* Effect.tryPromise(() =>
        testDb.query(
          "select reset_password_token from app_private.user_secrets where user_id = $1",
          [studentId],
        ),
      );
      expect(rows[0].reset_password_token).toBeTruthy();

      const resetRes = yield* reqEffect("POST", "/api/reset-password", {
        body: { token: rows[0].reset_password_token, password: "newpass123" },
      });
      expect(resetRes.status).toBe(200);
      studentCookie = getCookie(resetRes)!;
      expect(studentCookie).toBeTruthy();

      const me2 = yield* reqEffect("GET", "/api/me", { cookie: studentCookie });
      expect(me2.status).toBe(200);
      expect((yield* resJson(me2)).user.username).toBe("student1");
    }),
  );

  it.effect(
    "auth: a magic-link login verifies no other address of the account",
    Effect.fnUntraced(function* () {
      const query = (sql: string, params: unknown[]) =>
        Effect.tryPromise(() => testDb.query(sql, params));
      const created = yield* query(
        `select id from app_private.really_create_user('magic1', 'Magic One', null, true, 'magic1@test.com', 'magic123')`,
        [],
      );
      const userId = created.rows[0].id;
      yield* query(
        `insert into app_public.user_emails (user_id, email) values ($1, 'not-theirs@test.com')`,
        [userId],
      );

      const sent = yield* reqEffect("POST", "/api/magic-link", {
        body: { email: "magic1@test.com" },
      });
      expect(sent.status).toBe(200);
      const secrets = yield* query(
        `select magic_link_token from app_private.user_secrets where user_id = $1`,
        [userId],
      );
      const verified = yield* reqEffect("POST", "/api/magic-link/verify", {
        body: { token: secrets.rows[0].magic_link_token },
      });
      expect(verified.status).toBe(200);
      expect(getCookie(verified)).toBeTruthy();

      const addresses = yield* query(
        `select email, is_verified from app_public.user_emails where user_id = $1 order by email`,
        [userId],
      );
      expect(addresses.rows).toEqual([
        { email: "magic1@test.com", is_verified: true },
        { email: "not-theirs@test.com", is_verified: false },
      ]);
    }),
  );

  it.effect(
    "auth: a magic link verifies the address it was sent to, and dies with that address",
    Effect.fnUntraced(function* () {
      const query = (sql: string, params: unknown[]) =>
        Effect.tryPromise(() => testDb.query(sql, params));
      const created = yield* query(
        `select id from app_private.really_create_user('magic2', 'Magic Two', null, true, 'magic2@test.com', 'magic123')`,
        [],
      );
      const userId = created.rows[0].id;
      yield* query(
        `insert into app_public.user_emails (user_id, email, is_verified)
         values ($1, 'magic2-sent@test.com', true), ($1, 'magic2-other@test.com', true)`,
        [userId],
      );
      const requestLink = Effect.fnUntraced(function* (email: string) {
        const sent = yield* reqEffect("POST", "/api/magic-link", { body: { email } });
        expect(sent.status).toBe(200);
        const secrets = yield* query(
          `select magic_link_token from app_private.user_secrets where user_id = $1`,
          [userId],
        );
        return secrets.rows[0].magic_link_token as string;
      });
      const follow = (token: string) =>
        reqEffect("POST", "/api/magic-link/verify", { body: { token } });

      // Only a verified address is mailed, so the addresses lose verification after the send:
      // what the link verifies then shows which address it proves.
      const token = yield* requestLink("magic2-sent@test.com");
      yield* query(
        `update app_public.user_emails set is_verified = false, is_primary = false where user_id = $1`,
        [userId],
      );
      expect((yield* follow(token)).status).toBe(200);
      const addresses = yield* query(
        `select email, is_verified, is_primary from app_public.user_emails where user_id = $1 order by email`,
        [userId],
      );
      expect(addresses.rows).toEqual([
        { email: "magic2-other@test.com", is_verified: false, is_primary: false },
        { email: "magic2-sent@test.com", is_verified: true, is_primary: true },
        { email: "magic2@test.com", is_verified: false, is_primary: false },
      ]);

      const orphaned = yield* requestLink("magic2-sent@test.com");
      // An account keeps at least one verified address, so another one is verified first.
      yield* query(
        `update app_public.user_emails set is_verified = true where email = 'magic2@test.com'`,
        [],
      );
      yield* query(`delete from app_public.user_emails where email = 'magic2-sent@test.com'`, []);
      const refused = yield* follow(orphaned);
      expect(refused.status).toBe(400);
      expect(getCookie(refused)).toBeNull();
    }),
  );

  const sql = (text: string, params: unknown[] = []) =>
    Effect.tryPromise(() => testDb.query(text, params));
  /** Invites a student as staff do. The account is unclaimed. */
  const inviteStudent = Effect.fnUntraced(function* (name: string, email: string) {
    const res = yield* reqEffect("POST", "/api/admin/invitations", {
      cookie: adminCookie,
      body: { name, email, role: "student" },
    });
    expect(res.status).toBe(200);
    return (yield* resJson(res)).person.id as string;
  });
  const secretsOf = (userId: string) =>
    sql(
      `select magic_link_token, reset_password_token from app_private.user_secrets where user_id = $1`,
      [userId],
    ).pipe(Effect.map((result) => result.rows[0]));
  const meOf = Effect.fnUntraced(function* (res: HttpClientResponse.HttpClientResponse) {
    return yield* resJson(yield* reqEffect("GET", "/api/me", { cookie: getCookie(res)! }));
  });
  const claimed = { needsOnboarding: true, user: { role: "student", is_verified: true } };

  it.effect(
    "claiming: a login link logs an unclaimed account in and starts onboarding",
    Effect.fnUntraced(function* () {
      const userId = yield* inviteStudent("Claim Link", "claim-link@test.com");
      yield* reqEffect("POST", "/api/magic-link", { body: { email: "claim-link@test.com" } });
      const res = yield* reqEffect("POST", "/api/magic-link/verify", {
        body: { token: (yield* secretsOf(userId)).magic_link_token },
      });
      expect(res.status).toBe(200);
      expect(yield* meOf(res)).toMatchObject(claimed);
    }),
  );

  it.effect(
    "claiming: a password reset logs an unclaimed account in and starts onboarding",
    Effect.fnUntraced(function* () {
      const userId = yield* inviteStudent("Claim Reset", "claim-reset@test.com");
      yield* reqEffect("POST", "/api/forgot-password", {
        body: { email: "claim-reset@test.com" },
      });
      const res = yield* reqEffect("POST", "/api/reset-password", {
        body: { token: (yield* secretsOf(userId)).reset_password_token, password: "claimed123" },
      });
      expect(res.status).toBe(200);
      expect(yield* meOf(res)).toMatchObject(claimed);
    }),
  );

  it.effect(
    "claiming: a password reset goes to the unclaimed account, not another holder of the address",
    Effect.fnUntraced(function* () {
      const userId = yield* inviteStudent("Claim Holder", "claim-holder@test.com");
      // Another account's unverified copy. A reset used to take the highest id, so give it that.
      const copy = yield* sql(
        `insert into app_public.user_emails (id, user_id, email)
         select 'ffffffff-ffff-4fff-bfff-ffffffffffff', id, 'claim-holder@test.com'
           from app_public.users where username = 'admin'`,
      );
      expect(copy.rowCount).toBe(1);
      yield* reqEffect("POST", "/api/forgot-password", {
        body: { email: "claim-holder@test.com" },
      });
      const res = yield* reqEffect("POST", "/api/reset-password", {
        body: { token: (yield* secretsOf(userId)).reset_password_token, password: "claimed123" },
      });
      expect(res.status).toBe(200);
      expect(yield* meOf(res)).toMatchObject(claimed);
    }),
  );

  it.effect(
    "claiming: a mailed link is dead once another account has verified the address",
    Effect.fnUntraced(function* () {
      const email = "claim-taken@test.com";
      const userId = yield* inviteStudent("Claim Taken", email);
      yield* reqEffect("POST", "/api/magic-link", { body: { email } });
      yield* reqEffect("POST", "/api/forgot-password", { body: { email } });
      const tokens = yield* secretsOf(userId);
      const holder = yield* sql(
        `insert into app_public.user_emails (user_id, email, is_verified)
         select id, $1, true from app_public.users where username = 'admin'`,
        [email],
      );
      expect(holder.rowCount).toBe(1);

      const link = yield* reqEffect("POST", "/api/magic-link/verify", {
        body: { token: tokens.magic_link_token },
      });
      expect(link.status).toBe(400);
      const reset = yield* reqEffect("POST", "/api/reset-password", {
        body: { token: tokens.reset_password_token, password: "claimed123" },
      });
      expect(reset.status).toBe(400);
    }),
  );

  it.effect(
    "claiming: signup with an invited address makes no account and mails a login link",
    Effect.fnUntraced(function* () {
      const userId = yield* inviteStudent("Claim Signup", "claim-signup@test.com");
      const family = yield* sql(
        `insert into app_public.families (name, slug) values ('Claim QR', 'claim-qr') returning id`,
      );
      const invitation = yield* sql(
        `insert into app_public.family_invitations (family_id, code, invited_role)
         values ($1, 'claim-code', 'parent') returning id`,
        [family.rows[0].id],
      );
      const res = yield* reqEffect("POST", `/api/invitation/${invitation.rows[0].id}/accept`, {
        body: {
          code: "claim-code",
          name: "Claim Signup",
          username: "claim_signup_again",
          password: "claimed123",
          email: "claim-signup@test.com",
        },
      });
      expect(res.status).toBe(400);
      expect((yield* resJson(res)).message).toContain("login link");
      expect(getCookie(res)).toBeNull();
      const accounts = yield* sql(
        `select user_id from app_public.user_emails where email = 'claim-signup@test.com'`,
      );
      expect(accounts.rows).toEqual([{ user_id: userId }]);
      expect((yield* secretsOf(userId)).magic_link_token).toBeTruthy();
    }),
  );

  it.effect(
    "claiming: an invited account with a password or a linked login is never claimed by email",
    Effect.fnUntraced(function* () {
      const withPassword = yield* inviteStudent("Has Password", "has-password@test.com");
      yield* sql(
        `update app_private.user_secrets set password_hash = crypt('mine12345', gen_salt('bf'))
          where user_id = $1`,
        [withPassword],
      );
      const withIdentity = yield* inviteStudent("Has Identity", "has-identity@test.com");
      yield* sql(
        `insert into app_public.user_authentications (user_id, service, identifier, details)
         values ($1, 'google', 'claim-has-identity', '{}')`,
        [withIdentity],
      );

      for (const [userId, email] of [
        [withPassword, "has-password@test.com"],
        [withIdentity, "has-identity@test.com"],
      ]) {
        yield* reqEffect("POST", "/api/magic-link", { body: { email } });
        expect((yield* secretsOf(userId)).magic_link_token).toBeNull();

        yield* reqEffect("POST", "/api/forgot-password", { body: { email } });
        const reset = yield* reqEffect("POST", "/api/reset-password", {
          body: { token: (yield* secretsOf(userId)).reset_password_token, password: "other12345" },
        });
        expect(reset.status).toBe(200);
        const address = yield* sql(
          `select is_verified from app_public.user_emails where user_id = $1`,
          [userId],
        );
        expect(address.rows).toEqual([{ is_verified: false }]);
      }
    }),
  );

  it.effect(
    "onboarding: a refused answer saves nothing, and a finished account cannot finish again",
    Effect.fnUntraced(function* () {
      const query = (sql: string, params: unknown[]) =>
        Effect.tryPromise(() => testDb.query(sql, params));
      const created = yield* query(
        `select id from app_private.really_create_user('onb1', 'Onb One', null, true, 'onb1@test.com', 'onb12345')`,
        [],
      );
      const userId = created.rows[0].id;
      const login = yield* reqEffect("POST", "/api/login", {
        body: { id: "onb1", password: "onb12345" },
      });
      const cookie = getCookie(login)!;
      const me = () => reqEffect("GET", "/api/me", { cookie }).pipe(Effect.flatMap(resJson));
      // A free member has no onboarding until something admits them.
      expect(yield* me()).toMatchObject({ needsOnboarding: false, user: { role: null } });
      yield* query(`select app_private.admit_user($1)`, [userId]);
      expect(yield* me()).toMatchObject({ needsOnboarding: true, user: { role: "student" } });

      const finish = (body: unknown) =>
        reqEffect("POST", "/api/onboarding/finish", { body, cookie });
      const profile = { background: "Saved?", instruments: [] };

      const taken = yield* finish({ name: "Renamed", username: "admin", profile });
      expect(taken.status).toBe(409);
      const hasPassword = yield* finish({
        name: "Renamed",
        username: "onb1_new",
        password: "another-pass",
        profile,
      });
      expect(hasPassword.status).toBe(409);
      const after = yield* query(
        `select u.name, u.username, u.onboarded_at, p.user_id as profile
           from app_public.users u left join app_public.student_profiles p on p.user_id = u.id
          where u.id = $1`,
        [userId],
      );
      expect(after.rows).toEqual([
        { name: "Onb One", username: "onb1", onboarded_at: null, profile: null },
      ]);
      const oldPassword = yield* reqEffect("POST", "/api/login", {
        body: { id: "onb1", password: "onb12345" },
      });
      expect(oldPassword.status).toBe(200);

      const done = yield* finish({ name: "Renamed", username: "onb1_new", profile });
      expect(done.status).toBe(200);
      const again = yield* finish({ name: "Again", username: "onb1_again" });
      expect(again.status).toBe(409);
      const meAfter = yield* me();
      expect(meAfter).toMatchObject({ needsOnboarding: false, user: { username: "onb1_new" } });
    }),
  );

  it.effect(
    "invitations: a new account from an invitation that names no role is a student",
    Effect.fnUntraced(function* () {
      const query = (sql: string, params: unknown[]) =>
        Effect.tryPromise(() => testDb.query(sql, params));
      const family = yield* query(
        `insert into app_public.families (slug, name) values ('no-role-invite', 'No Role') returning id`,
        [],
      );
      // A billing contact, which a family needs before a student, and no owner.
      yield* query(
        `with payer as (
           select id from app_private.really_create_user('nri_payer', 'Payer', null, true, 'nri_payer@test.com', 'payer123')
         ), admitted as (
           select id, app_private.admit_user(id, 'parent') from payer
         )
         insert into app_public.family_memberships (family_id, user_id, is_billing_contact)
         select $1, id, true from admitted`,
        [family.rows[0].id],
      );
      const invitation = yield* query(
        `insert into app_public.family_invitations (family_id, code, invited_role)
         values ($1, 'nri-code', null) returning id`,
        [family.rows[0].id],
      );

      const accepted = yield* reqEffect("POST", `/api/invitation/${invitation.rows[0].id}/accept`, {
        body: {
          code: "nri-code",
          username: "nri_child",
          password: "nri_child123",
          name: "Invited Child",
          email: "nri_child@test.com",
        },
      });
      expect(accepted.status).toBe(200);
      const user = yield* resJson(accepted);
      expect(user.role).toBe("student");

      const stored = yield* query(
        `select u.role, m.is_owner from app_public.users u
           join app_public.family_memberships m on m.user_id = u.id
          where u.id = $1`,
        [user.id],
      );
      expect(stored.rows).toEqual([{ role: "student", is_owner: false }]);

      // A stored invitation to an address is not a QR invitation, so its code signs nobody up.
      const mailed = yield* query(
        `insert into app_public.family_invitations (family_id, email, code, invited_role)
         values ($1, 'nri_mailed@test.com', 'nri-mailed', 'parent') returning id`,
        [family.rows[0].id],
      );
      const shown = yield* reqEffect("GET", `/api/invitation/${mailed.rows[0].id}?code=nri-mailed`);
      expect(shown.status).toBe(404);
      const taken = yield* reqEffect("POST", `/api/invitation/${mailed.rows[0].id}/accept`, {
        body: {
          code: "nri-mailed",
          username: "nri_intruder",
          password: "nri_intruder1",
          name: "Intruder",
        },
      });
      expect(taken.status).toBe(400);
    }),
  );

  it.effect(
    "auth: admin authorization follows live DB session and role state",
    Effect.fnUntraced(function* () {
      const loginRes = yield* reqEffect("POST", "/api/login", {
        body: { id: "admin", password: "admin123" },
      });
      const freshAdminCookie = getCookie(loginRes);
      expect(freshAdminCookie).toBeTruthy();

      const cookieId = cookieIdFromToken(freshAdminCookie!);
      const sessionRows = yield* Effect.tryPromise(() =>
        testDb.query("select id, user_id from app_private.sessions where cookie_id = $1", [
          cookieId,
        ]),
      );
      expect(sessionRows.rows[0]?.id).toBeTruthy();
      expect(sessionRows.rows[0]?.user_id).toBeTruthy();

      yield* Effect.tryPromise(() =>
        testDb.query("delete from app_private.sessions where id = $1", [sessionRows.rows[0].id]),
      );

      const revoked = yield* reqEffect("GET", "/api/admin/courses", { cookie: freshAdminCookie! });
      expect(revoked.status).toBe(401);

      const deletedRows = yield* Effect.tryPromise(() =>
        testDb.query("select 1 from app_private.sessions where cookie_id = $1", [cookieId]),
      );
      expect(deletedRows.rowCount).toBe(0);

      const reloginRes = yield* reqEffect("POST", "/api/login", {
        body: { id: "admin", password: "admin123" },
      });
      const roleChangeCookie = getCookie(reloginRes);
      expect(roleChangeCookie).toBeTruthy();

      yield* Effect.tryPromise(() =>
        testDb.query("update app_public.users set role = 'student' where username = 'admin'"),
      );

      const forbidden = yield* reqEffect("GET", "/api/admin/courses", {
        cookie: roleChangeCookie!,
      });
      expect(forbidden.status).toBe(403);

      yield* Effect.tryPromise(() =>
        testDb.query("update app_public.users set role = 'admin' where username = 'admin'"),
      );
    }),
  );

  it.effect(
    "auth: oauth start routes redirect and callbacks require valid state",
    Effect.fnUntraced(function* () {
      const googleStart = yield* reqEffect("GET", "/api/oauth/google?redirect=%2Fsettings");
      expect(googleStart.status).toBe(302);
      expect(googleStart.headers["location"]).toMatch(
        /^https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/,
      );
      const googleLocation = new URL(googleStart.headers["location"]!);
      expect(googleLocation.searchParams.get("client_id")).toBe(process.env.GOOGLE_CLIENT_ID);
      expect(googleLocation.searchParams.get("access_type")).toBe("offline");
      expect(googleLocation.searchParams.get("redirect_uri")).toBe(
        `${CONFIGURED_ROOT_URL}/api/oauth/google/callback`,
      );
      expect(googleLocation.searchParams.get("code_challenge")).toBeTruthy();
      expect(googleLocation.searchParams.get("state")).toBeTruthy();
      expect(hasCookie(googleStart, "oauth_google")).toBe(true);
      expect(hasCookie(googleStart, "oauth_google_redirect")).toBe(true);
      expect(googleStart.headers["set-cookie"]).toContain("SameSite=Lax");

      const googleCallback = yield* reqEffect(
        "GET",
        `/api/oauth/google/callback?code=fake-code&state=${googleLocation.searchParams.get("state")!}`,
      );
      expect(googleCallback.status).toBe(400);
      expect(yield* resJson(googleCallback)).toEqual({
        _tag: "Denied",
        message: "Invalid or expired Google OAuth state",
      });

      const appleStart = yield* reqEffect("GET", "/api/oauth/apple?redirect=%2Fdashboard");
      expect(appleStart.status).toBe(302);
      expect(appleStart.headers["location"]).toMatch(
        /^https:\/\/appleid\.apple\.com\/auth\/authorize\?/,
      );
      const appleLocation = new URL(appleStart.headers["location"]!);
      expect(appleLocation.searchParams.get("client_id")).toBe(process.env.APPLE_CLIENT_ID);
      expect(appleLocation.searchParams.get("redirect_uri")).toBe(
        `${CONFIGURED_ROOT_URL}/api/oauth/apple/callback`,
      );
      expect(appleLocation.searchParams.get("response_mode")).toBe("form_post");
      expect(appleLocation.searchParams.get("state")).toBeTruthy();
      expect(hasCookie(appleStart, "oauth_apple")).toBe(true);
      expect(hasCookie(appleStart, "oauth_apple_redirect")).toBe(true);
      expect(appleStart.headers["set-cookie"]).toContain("SameSite=None");

      const appleCallbackForm = new FormData();
      appleCallbackForm.append("code", "fake-code");
      appleCallbackForm.append("state", appleLocation.searchParams.get("state")!);
      const appleCallback = yield* reqEffect("POST", "/api/oauth/apple/callback", {
        body: appleCallbackForm,
      });
      expect(appleCallback.status).toBe(400);
      expect(yield* resJson(appleCallback)).toEqual({
        _tag: "Denied",
        message: "Invalid or expired Apple OAuth state",
      });
    }),
  );

  it.effect(
    "admin: gcal connect redirects and callback requires valid state",
    Effect.fnUntraced(function* () {
      const connect = yield* reqEffect("GET", "/api/admin/gcal/connect", {
        cookie: adminCookie,
        csrf: false,
      });
      expect(connect.status).toBe(302);
      const location = connect.headers["location"];
      expect(location).toBeTruthy();
      const authUrl = new URL(location!);
      expect(authUrl.origin).toBe("https://accounts.google.com");
      expect(authUrl.pathname).toBe("/o/oauth2/v2/auth");
      expect(authUrl.searchParams.get("client_id")).toBe(process.env.GOOGLE_CALENDAR_CLIENT_ID);
      expect(authUrl.searchParams.get("access_type")).toBe("offline");
      expect(authUrl.searchParams.get("redirect_uri")).toBe(
        `${CONFIGURED_ROOT_URL}/api/admin/gcal/callback`,
      );
      expect(authUrl.searchParams.get("code_challenge")).toBeTruthy();
      expect(authUrl.searchParams.get("state")).toBeTruthy();
      expect(hasCookie(connect, "gcal_oauth")).toBeTruthy();
      expect(connect.headers["set-cookie"]).toContain("SameSite=Lax");

      const callback = yield* reqEffect(
        "GET",
        `/api/admin/gcal/callback?code=fake-code&state=${authUrl.searchParams.get("state")!}`,
        { cookie: adminCookie, csrf: false },
      );
      expect(callback.status).toBe(400);
      expect(yield* resJson(callback)).toEqual({
        error: "Invalid or expired Google Calendar OAuth state",
      });
    }),
  );

  it.effect(
    "materials: a notation file the importer cannot read uploads without notation tracks",
    Effect.fnUntraced(function* () {
      // Cut off inside the score-partwise header, so the importer throws while it reads the version.
      const truncated = Buffer.from(
        '<?xml version="1.0" encoding="UTF-8"?>\n<score-partwise version="3.1">\n  <part-list>\n',
      );
      const formData = new FormData();
      formData.append(
        "file",
        new File([truncated], `truncated-${Date.now()}.musicxml`, { type: "application/xml" }),
      );
      formData.append("title", "Truncated Score");
      formData.append("visibility", "global");
      const upload = yield* reqEffect("POST", "/api/admin/materials/upload", {
        body: formData,
        cookie: adminCookie,
      });
      expect(upload.status).toBe(200);
      const material = yield* resJson(upload);
      expect(material.title).toBe("Truncated Score");
      expect(material.notation_tracks).toBeNull();
    }),
  );

  it.effect(
    "materials: upload dedupes by hash and repairs missing blobs",
    Effect.fnUntraced(function* () {
      const bytes = Buffer.from(`%PDF-1.4\n% dedupe test ${Date.now()}\n`);

      const uploadMaterial = (title: string, filename: string, visibility: "global" | "course") => {
        const formData = new FormData();
        formData.append("file", new File([bytes], filename, { type: "application/pdf" }));
        formData.append("title", title);
        formData.append("visibility", visibility);
        return reqEffect("POST", "/api/admin/materials/upload", {
          body: formData,
          cookie: adminCookie,
        });
      };

      const firstUpload = yield* uploadMaterial("Original Title", "original-upload.pdf", "global");
      expect(firstUpload.status).toBe(200);
      const firstMaterial = yield* resJson(firstUpload);
      expect(firstMaterial.title).toBe("Original Title");
      expect(firstMaterial.original_filename).toBe("original-upload.pdf");
      expect(firstMaterial.visibility).toBe("global");

      const firstRow = (yield* Effect.tryPromise(() =>
        testDb.query(
          `select id, content_hash, storage_backend, storage_key from app_public.materials where id = $1`,
          [(firstMaterial as any).id],
        ),
      )).rows[0];
      expect(firstRow.content_hash).toBeTruthy();

      yield* Storage.use((storageService) =>
        storageService.delete({
          storageBackend: firstRow.storage_backend,
          storageKey: firstRow.storage_key,
        }),
      ).pipe(Effect.provide(Storage.layer.pipe(Layer.provide(NodeFileSystem.layer))));

      const missingDownload = yield* reqEffect(
        "GET",
        `/api/materials/${(firstMaterial as any).id}/download`,
        { cookie: adminCookie },
      );
      expect(missingDownload.status).toBe(500);
      const missingBody = yield* resJson(missingDownload);
      expect(missingBody._tag).toBe("InternalError");
      expect(missingBody.message).toBe("Something went wrong on our side.");
      expect(typeof missingBody.traceId).toBe("string");

      const secondUpload = yield* uploadMaterial(
        "Conflicting Title",
        "renamed-upload.pdf",
        "course",
      );
      expect(secondUpload.status).toBe(200);
      const secondMaterial = yield* resJson(secondUpload);
      expect(secondMaterial.id).toBe((firstMaterial as any).id);
      expect(secondMaterial.title).toBe("Original Title");
      expect(secondMaterial.original_filename).toBe("original-upload.pdf");
      expect(secondMaterial.visibility).toBe("global");

      const matchingRows = yield* Effect.tryPromise(() =>
        testDb.query(
          `select count(*)::int as count from app_public.materials where content_hash = $1`,
          [firstRow.content_hash],
        ),
      );
      expect(matchingRows.rows[0]?.count).toBe(1);
      expect(
        yield* Storage.use((storageService) =>
          storageService.exists({
            storageBackend: firstRow.storage_backend,
            storageKey: firstRow.storage_key,
          }),
        ).pipe(Effect.provide(Storage.layer.pipe(Layer.provide(NodeFileSystem.layer)))),
      ).toBe(true);
    }),
  );

  it.effect(
    "materials: an upload whose row cannot be saved leaves the stored file",
    Effect.fnUntraced(function* () {
      // The key is the content hash, so another material may already use the object.
      const bytes = Buffer.from(`%PDF-1.4\n% failed insert ${Date.now()}\n`);
      const formData = new FormData();
      formData.append("file", new File([bytes], "orphan.pdf", { type: "application/pdf" }));
      // Postgres refuses a NUL byte in text, so the insert fails after the file is stored.
      formData.append("title", "Refused\0Title");
      formData.append("visibility", "global");
      const upload = yield* reqEffect("POST", "/api/admin/materials/upload", {
        body: formData,
        cookie: adminCookie,
      });
      expect(upload.status).not.toBe(200);
      expect(
        yield* Storage.use((storage) =>
          storage.exists(storage.materialLocation(Storage.hashBytes(bytes))),
        ).pipe(Effect.provide(Storage.layer.pipe(Layer.provide(NodeFileSystem.layer)))),
      ).toBe(true);
    }),
  );

  it.effect(
    "materials: download of a material the reader cannot read answers 404",
    Effect.fnUntraced(function* () {
      const formData = new FormData();
      formData.append(
        "file",
        new File([Buffer.from(`%PDF-1.4\n% unreadable ${Date.now()}\n`)], "unreadable.pdf", {
          type: "application/pdf",
        }),
      );
      formData.append("title", "Unreadable Material");
      formData.append("visibility", "course");
      const upload = yield* reqEffect("POST", "/api/admin/materials/upload", {
        body: formData,
        cookie: adminCookie,
      });
      expect(upload.status).toBe(200);
      const material = yield* resJson(upload);

      const download = yield* reqEffect("GET", `/api/materials/${(material as any).id}/download`, {
        cookie: studentCookie,
      });
      expect(download.status).toBe(404);
      expect(yield* resJson(download)).toEqual({ _tag: "NotFound", message: "Material not found" });

      // The admin gets the same material, so the 404 above comes from the reader's access rule
      // and not from a material that does not exist.
      const adminDownload = yield* reqEffect(
        "GET",
        `/api/materials/${(material as any).id}/download`,
        { cookie: adminCookie },
      );
      expect(adminDownload.status).toBe(200);
    }),
  );

  it.effect(
    "courses: a parent acting as a child sees a course that the family's subscription or the child's schedule opens",
    Effect.fnUntraced(function* () {
      const createUser = (username: string, role: string) =>
        Effect.tryPromise(async () => {
          const r = await testDb.query(
            `select id from app_private.really_create_user($1::citext, $2, null, true, $3::citext, $4)`,
            [username, username, `${username}@test.com`, `${username}123`],
          );
          await testDb.query(`update app_public.users set role = $1 where id = $2`, [
            role,
            r.rows[0].id,
          ]);
          return r.rows[0].id as string;
        });
      // Each family has one parent (billing contact) and one child with no enrollment, so the
      // course can open for them only through the subscription or the schedule.
      const makeFamily = (slug: string, parentId: string, childId: string) =>
        Effect.tryPromise(async () => {
          const f = await testDb.query(
            `insert into app_public.families (slug, name) values ($1::citext, $1) returning id`,
            [slug],
          );
          await testDb.query(
            `insert into app_public.family_memberships (family_id, user_id, is_owner, is_billing_contact)
             values ($1, $2, true, true), ($1, $3, false, false)`,
            [f.rows[0].id, parentId, childId],
          );
        });

      const subParent = yield* createUser("subparent", "parent");
      const subChild = yield* createUser("subchild", "student");
      yield* makeFamily("sub-family", subParent, subChild);
      yield* Effect.tryPromise(() =>
        insertSubscription((text, params) => testDb.query(text, params), {
          payerId: subParent,
          customerId: "cus_sub",
        }),
      );

      const schedParent = yield* createUser("schedparent", "parent");
      const schedChild = yield* createUser("schedchild", "student");
      yield* makeFamily("sched-family", schedParent, schedChild);
      yield* Effect.tryPromise(() =>
        testDb.query(
          `with rate as (
             insert into app_public.student_rates (student_id, rate_cents, lesson_duration_minutes, location_type)
             values ($1, 4000, 30, 'online') returning id
           )
           insert into app_public.recurring_schedules
             (student_rate_id, day_of_week, local_start_time, starts_on, active)
           select id, 2, '16:00', (now() at time zone 'America/Chicago')::date - 30, true from rate`,
          [schedChild],
        ),
      );

      const courseResult = yield* Effect.tryPromise(() =>
        testDb.query(
          `insert into app_public.courses (title) values ('Subscription Course') returning id`,
        ),
      );
      const newCourseId = courseResult.rows[0].id as string;

      const coursesFor = (parent: string, child: string) =>
        Effect.gen(function* () {
          const login = yield* reqEffect("POST", "/api/login", {
            body: { id: parent, password: `${parent}123` },
          });
          expect(login.status).toBe(200);
          const cookie = getCookie(login)!;
          const sw = yield* reqEffect("POST", "/api/switch-active-student", {
            body: { student_id: child },
            cookie,
          });
          expect(sw.status).toBe(200);
          const res = yield* reqEffect("GET", "/api/courses", { cookie });
          expect(res.status).toBe(200);
          return (yield* resJson(res)) as Array<{ id: string }>;
        });

      expect((yield* coursesFor("subparent", subChild)).map((c) => c.id)).toContain(newCourseId);
      expect((yield* coursesFor("schedparent", schedChild)).map((c) => c.id)).toContain(
        newCourseId,
      );
    }),
  );

  it.effect(
    "assignments: tracking shows the active child's time and self-reviews, and a review records its own student's time",
    Effect.fnUntraced(function* () {
      const sql = (text: string, values: unknown[] = []) =>
        Effect.tryPromise(() => testDb.query(text, values));
      const createUser = (username: string, role: string) =>
        Effect.gen(function* () {
          const created = yield* sql(
            `select id from app_private.really_create_user($1::citext, $2, null, true, $3::citext, $4)`,
            [username, username, `${username}@test.com`, `${username}123`],
          );
          const id = created.rows[0].id as string;
          yield* sql(`update app_public.users set role = $1 where id = $2`, [role, id]);
          return id;
        });
      const loginAs = (username: string) =>
        Effect.gen(function* () {
          const login = yield* reqEffect("POST", "/api/login", {
            body: { id: username, password: `${username}123` },
          });
          expect(login.status).toBe(200);
          return getCookie(login)!;
        });

      const parent = yield* createUser("trackparent", "parent");
      const childA = yield* createUser("trackchilda", "student");
      const childB = yield* createUser("trackchildb", "student");
      const family = yield* sql(
        `insert into app_public.families (slug, name) values ($1::citext, $2) returning id`,
        ["track-family", "Track Family"],
      );
      yield* sql(
        `insert into app_public.family_memberships (family_id, user_id, is_owner, is_billing_contact)
         values ($1, $2, true, true), ($1, $3, false, false), ($1, $4, false, false)`,
        [family.rows[0].id, parent, childA, childB],
      );
      const material = yield* sql(
        `insert into app_public.materials (title, original_filename, storage_key, mime_type, file_size, visibility) values ($1, $2, $3, $4, $5, $6) returning id`,
        ["Tracked Etude", "tracked.pdf", "/data/tracked.pdf", "application/pdf", 1024, "course"],
      );
      const materialId = material.rows[0].id as string;
      yield* sql(
        `insert into app_public.student_materials (student_id, material_id) values ($1, $3), ($2, $3)`,
        [childA, childB, materialId],
      );
      yield* sql(
        `insert into app_public.assignment_progress (student_id, material_id, listened_seconds)
         values ($2, $3, 7), ($1, $3, 100)`,
        [childA, childB, materialId],
      );
      yield* sql(
        `insert into app_public.assignment_reviews (student_id, material_id, stars, listened_seconds)
         values ($1, $3, 4, 90), ($2, $3, 2, 5)`,
        [childA, childB, materialId],
      );

      const parentCookie = yield* loginAs("trackparent");
      // Sharing a family is not enough: only a student can be acted for.
      const coparent = yield* createUser("trackcoparent", "parent");
      yield* sql(
        `insert into app_public.family_memberships (family_id, user_id, is_owner, is_billing_contact)
         values ($1, $2, false, false)`,
        [family.rows[0].id, coparent],
      );
      const actForParent = yield* reqEffect("POST", "/api/switch-active-student", {
        body: { student_id: coparent },
        cookie: parentCookie,
      });
      expect(actForParent.status).toBe(403);
      const trackingFor = (child: string) =>
        Effect.gen(function* () {
          const sw = yield* reqEffect("POST", "/api/switch-active-student", {
            body: { student_id: child },
            cookie: parentCookie,
          });
          expect(sw.status).toBe(200);
          const res = yield* reqEffect("GET", `/api/assignments/${materialId}/tracking`, {
            cookie: parentCookie,
          });
          expect(res.status).toBe(200);
          // The list matches progress by student and material, and only the acted-for child's.
          const list = yield* reqEffect("GET", "/api/assignments", { cookie: parentCookie });
          expect(list.status).toBe(200);
          return {
            ...((yield* resJson(res)) as {
              listened_seconds: number;
              reviews: Array<{ stars: number }>;
            }),
            listed: ((yield* resJson(list)) as Array<{ id: string; listened_seconds: number }>).map(
              ({ id, listened_seconds }) => ({ id, listened_seconds }),
            ),
          };
        });
      const a = yield* trackingFor(childA);
      expect(a.listened_seconds).toBe(100);
      expect(a.listed).toEqual([{ id: materialId, listened_seconds: 100 }]);
      expect(a.reviews.map((review) => review.stars)).toEqual([4]);
      const b = yield* trackingFor(childB);
      expect(b.listened_seconds).toBe(7);
      expect(b.listed).toEqual([{ id: materialId, listened_seconds: 7 }]);
      expect(b.reviews.map((review) => review.stars)).toEqual([2]);

      // Child B's progress row is also visible to the family, so the review must take child A's.
      const childCookie = yield* loginAs("trackchilda");
      const review = yield* reqEffect("POST", `/api/assignments/${materialId}/reviews`, {
        body: { stars: 5 },
        cookie: childCookie,
      });
      expect(review.status).toBe(200);
      expect(((yield* resJson(review)) as { listened_seconds: number }).listened_seconds).toBe(100);
      const own = yield* reqEffect("GET", `/api/assignments/${materialId}/tracking`, {
        cookie: childCookie,
      });
      expect(
        ((yield* resJson(own)) as { reviews: Array<{ stars: number }> }).reviews.map(
          (entry) => entry.stars,
        ),
      ).toEqual([5, 4]);
    }),
  );

  it.effect(
    "messages: student can send a message to staff",
    Effect.fnUntraced(function* () {
      const create = yield* reqEffect("POST", "/api/messages", {
        body: { body: "Can we move this week's lesson to Friday?" },
        cookie: studentCookie,
      });
      expect(create.status).toBe(200);
      const created = yield* resJson(create);
      expect(created.sender_id).toBe(studentId);
      expect(created.body).toBe("Can we move this week's lesson to Friday?");
      expect(created.recipient_id).toBeTruthy();

      const { rows } = yield* Effect.tryPromise(() =>
        testDb.query(
          `select m.sender_id, m.body, u.role as recipient_role from app_public.messages m join app_public.users u on u.id = m.recipient_id where m.id = $1`,
          [created.id],
        ),
      );
      expect(rows[0]?.sender_id).toBe(studentId);
      expect(rows[0]?.body).toBe("Can we move this week's lesson to Friday?");
      expect(["admin", "teacher"]).toContain(rows[0]?.recipient_role);
    }),
  );

  it.effect(
    "assignments: tracks playback time and self-reviews",
    Effect.fnUntraced(function* () {
      const notationTracks = [
        { index: 0, name: "Lead Guitar", short_name: "Lead", is_percussion: false },
        { index: 1, name: "Bass", short_name: "Bass", is_percussion: false },
      ];
      const notationMat = (yield* Effect.tryPromise(() =>
        testDb.query(
          `insert into app_public.materials (title, original_filename, storage_key, mime_type, file_size, visibility, notation_tracks) values ($1, $2, $3, $4, $5, $6, $7::jsonb) returning id`,
          [
            "Etude in G",
            "etude.gp5",
            "/data/etude.gp5",
            "application/octet-stream",
            4096,
            "course",
            JSON.stringify(notationTracks),
          ],
        ),
      )).rows[0];

      const missingTrack = yield* reqEffect("POST", `/api/admin/students/${studentId}/assign`, {
        body: { material_id: notationMat.id },
        cookie: adminCookie,
      });
      expect(missingTrack.status).toBe(400);

      const assign = yield* reqEffect("POST", `/api/admin/students/${studentId}/assign`, {
        body: { material_id: notationMat.id, assigned_track_index: 1 },
        cookie: adminCookie,
      });
      expect(assign.status).toBe(200);

      const assignmentRow = yield* Effect.tryPromise(() =>
        testDb.query(
          `select assigned_track_index from app_public.student_materials where student_id = $1 and material_id = $2`,
          [studentId, notationMat.id],
        ),
      );
      expect(assignmentRow.rows[0]?.assigned_track_index).toBe(1);

      const playback1 = yield* reqEffect("POST", `/api/assignments/${notationMat.id}/playback`, {
        body: { seconds: 35 },
        cookie: studentCookie,
      });
      expect(playback1.status).toBe(200);
      expect((yield* resJson(playback1)).listened_seconds).toBe(35);

      const review1 = yield* reqEffect("POST", `/api/assignments/${notationMat.id}/reviews`, {
        body: { stars: 4 },
        cookie: studentCookie,
      });
      expect(review1.status).toBe(200);
      const review1Body = yield* resJson(review1);
      expect(review1Body.stars).toBe(4);
      expect(review1Body.listened_seconds).toBe(35);

      const playback2 = yield* reqEffect("POST", `/api/assignments/${notationMat.id}/playback`, {
        body: { seconds: 25 },
        cookie: studentCookie,
      });
      expect(playback2.status).toBe(200);
      expect((yield* resJson(playback2)).listened_seconds).toBe(60);

      const review2 = yield* reqEffect("POST", `/api/assignments/${notationMat.id}/reviews`, {
        body: { stars: 5 },
        cookie: studentCookie,
      });
      expect(review2.status).toBe(200);
      const review2Body = yield* resJson(review2);
      expect(review2Body.stars).toBe(5);
      expect(review2Body.listened_seconds).toBe(60);

      const take = yield* reqEffect("POST", "/api/practice-takes", {
        body: {
          material_id: notationMat.id,
          bpm: 90,
          subdivision: 1,
          notes_heard: 16,
          on_time_pct: 75,
          mean_offset_ms: -4,
          spread_ms: 12,
        },
        cookie: studentCookie,
      });
      expect(take.status).toBe(200);

      // The staff resource carries each assignment's listening time and takes.
      const staffList = yield* reqEffect("GET", "/api/assignments/students", {
        cookie: adminCookie,
      });
      expect(staffList.status).toBe(200);
      const everyStudent = yield* resJson(staffList);
      const one = yield* reqEffect("GET", `/api/assignments/students?student_id=${studentId}`, {
        cookie: adminCookie,
      });
      expect(one.status).toBe(200);
      const oneStudent = yield* resJson(one);
      expect(oneStudent).toEqual(
        everyStudent.filter((row: { id: string }) => row.id === studentId),
      );
      expect(oneStudent).toMatchObject([
        {
          id: studentId,
          materials: [
            {
              id: notationMat.id,
              assigned_track_index: 1,
              listened_seconds: 60,
              takes: [{ student_id: studentId, on_time_pct: 75 }],
            },
          ],
        },
      ]);
      expect(
        (yield* reqEffect("GET", "/api/assignments/students", { cookie: studentCookie })).status,
      ).toBe(403);

      const adminAttempt = yield* reqEffect("POST", `/api/assignments/${notationMat.id}/playback`, {
        body: { seconds: 10 },
        cookie: adminCookie,
      });
      expect(adminAttempt.status).toBe(403);

      expect(
        (yield* reqEffect("DELETE", `/api/admin/students/${studentId}/assign/${notationMat.id}`, {
          cookie: adminCookie,
        })).status,
      ).toBe(200);
      expect(
        (yield* reqEffect("DELETE", `/api/admin/materials/${notationMat.id}`, {
          cookie: adminCookie,
        })).status,
      ).toBe(200);
    }),
  );

  it.effect(
    "curriculum: admin CRUD, enrollment, student views",
    Effect.fnUntraced(function* () {
      const createCourse = yield* reqEffect("POST", "/api/admin/courses", {
        body: { title: "Guitar 101", instrument: "guitar", description: "Beginner guitar" },
        cookie: adminCookie,
      });
      expect(createCourse.status).toBe(200);
      const course = yield* resJson(createCourse);
      const courseId = course.id;
      expect(course.title).toBe("Guitar 101");

      const updateCourse = yield* reqEffect("PATCH", `/api/admin/courses/${courseId}`, {
        body: { description: "Updated beginner guitar" },
        cookie: adminCookie,
      });
      expect(updateCourse.status).toBe(200);
      expect((yield* resJson(updateCourse)).description).toBe("Updated beginner guitar");

      const createMod = yield* reqEffect("POST", `/api/admin/courses/${courseId}/modules`, {
        body: { title: "Week 1: Basics", sort_order: 1 },
        cookie: adminCookie,
      });
      expect(createMod.status).toBe(200);
      const mod = yield* resJson(createMod);
      const moduleId = mod.id;

      const updateMod = yield* reqEffect("PATCH", `/api/admin/modules/${moduleId}`, {
        body: { title: "Week 1: Fundamentals" },
        cookie: adminCookie,
      });
      expect(updateMod.status).toBe(200);
      expect((yield* resJson(updateMod)).title).toBe("Week 1: Fundamentals");
      const notADocument = yield* reqEffect("PATCH", `/api/admin/modules/${moduleId}`, {
        body: { content: { type: "paragraph", content: "text" } },
        cookie: adminCookie,
      });
      expect(notADocument.status).toBe(400);

      const globalMat = (yield* Effect.tryPromise(() =>
        testDb.query(
          `insert into app_public.materials (title, original_filename, storage_key, mime_type, file_size, visibility) values ($1, $2, $3, $4, $5, $6) returning id`,
          ["Chord Chart", "chords.pdf", "/data/chords.pdf", "application/pdf", 12345, "global"],
        ),
      )).rows[0];

      const privateMat = (yield* Effect.tryPromise(() =>
        testDb.query(
          `insert into app_public.materials (title, original_filename, storage_key, mime_type, file_size, visibility) values ($1, $2, $3, $4, $5, $6) returning id`,
          ["Private Notes", "notes.pdf", "/data/notes.pdf", "application/pdf", 5432, "course"],
        ),
      )).rows[0];

      const attach = yield* reqEffect("PATCH", `/api/admin/modules/${moduleId}`, {
        body: {
          content: {
            type: "doc",
            content: [{ type: "materialEmbed", attrs: { materialId: globalMat.id } }],
          },
        },
        cookie: adminCookie,
      });
      expect(attach.status).toBe(200);

      const enroll = yield* reqEffect("POST", `/api/admin/students/${studentId}/enroll`, {
        body: { course_id: courseId },
        cookie: adminCookie,
      });
      expect(enroll.status).toBe(200);

      const assign = yield* reqEffect("POST", `/api/admin/students/${studentId}/assign`, {
        body: { material_id: privateMat.id },
        cookie: adminCookie,
      });
      expect(assign.status).toBe(200);

      const adminCourses = yield* reqEffect("GET", "/api/admin/courses", { cookie: adminCookie });
      expect(adminCourses.status).toBe(200);
      expect((yield* resJson(adminCourses)).length).toBeGreaterThanOrEqual(1);

      const courses = yield* reqEffect("GET", "/api/courses", { cookie: studentCookie });
      expect(courses.status).toBe(200);
      const courseList = yield* resJson(courses);
      // The enrolled course, and the free course the migrations seed, which any account reads.
      expect(courseList.map((c: { title: string }) => c.title).sort()).toEqual([
        "Drum rudiments",
        "Guitar 101",
      ]);

      const detail = yield* reqEffect("GET", `/api/courses/${courseId}`, { cookie: studentCookie });
      expect(detail.status).toBe(200);
      const courseDetail = yield* resJson(detail);
      expect(courseDetail.modules).toHaveLength(1);
      expect(courseDetail.modules[0].materials).toHaveLength(1);
      expect(courseDetail.modules[0].materials[0].title).toBe("Chord Chart");

      const library = yield* reqEffect("GET", "/api/library", { cookie: studentCookie });
      expect(library.status).toBe(200);
      const libraryList = (yield* resJson(library)) as TitledItem[];
      expect(libraryList.some((material) => material.title === "Chord Chart")).toBe(true);

      const assignments = yield* reqEffect("GET", "/api/assignments", { cookie: studentCookie });
      expect(assignments.status).toBe(200);
      const assignList = (yield* resJson(assignments)) as TitledItem[];
      expect(assignList.some((material) => material.title === "Private Notes")).toBe(true);

      expect(
        (yield* reqEffect("DELETE", `/api/admin/students/${studentId}/assign/${privateMat.id}`, {
          cookie: adminCookie,
        })).status,
      ).toBe(200);
      expect(
        (yield* reqEffect("DELETE", `/api/admin/students/${studentId}/enroll/${courseId}`, {
          cookie: adminCookie,
        })).status,
      ).toBe(200);

      const empty = yield* reqEffect("GET", "/api/courses", { cookie: studentCookie });
      expect(empty.status).toBe(200);
      // Only the free course is left once the enrollment ends.
      expect((yield* resJson(empty)).map((c: { title: string }) => c.title)).toEqual([
        "Drum rudiments",
      ]);

      expect(
        (yield* reqEffect("DELETE", `/api/admin/modules/${moduleId}`, { cookie: adminCookie }))
          .status,
      ).toBe(200);
      expect(
        (yield* reqEffect("DELETE", `/api/admin/courses/${courseId}`, { cookie: adminCookie }))
          .status,
      ).toBe(200);
    }),
  );

  it.effect(
    "admin: submissions and student list",
    Effect.fnUntraced(function* () {
      const subs = yield* reqEffect("GET", "/api/admin/submissions", { cookie: adminCookie });
      expect(subs.status).toBe(200);
      const subList = (yield* resJson(subs)) as SubmissionSummary[];
      expect(subList.length).toBeGreaterThanOrEqual(1);
      const sub = subList.find((submission) => submission.email === "jane@example.com");
      expect(sub).toBeTruthy();
      if (!sub) throw new Error("Expected seeded submission to exist");
      expect(sub.is_read).toBe(false);

      const patch = yield* reqEffect("PATCH", `/api/admin/submissions/${sub.id}`, {
        body: { is_read: true },
        cookie: adminCookie,
      });
      expect(patch.status).toBe(200);

      const students = yield* reqEffect("GET", "/api/admin/people", { cookie: adminCookie });
      expect(students.status).toBe(200);
      const studentList = (yield* resJson(students)) as StudentSummary[];
      expect(studentList.some((student) => student.username === "student1")).toBe(true);
    }),
  );

  it.effect(
    "admin: the submissions list leaves spam out and the spam filter shows it",
    Effect.fnUntraced(function* () {
      yield* Effect.tryPromise(() =>
        testDb.query(
          `insert into app_public.contact_submissions (name, email, instrument, format, spam_reason)
           values ('Spam Row', 'spam-row@example.com', 'drums', 'in-person', 'proxy')`,
        ),
      );
      const list = (path: string) =>
        reqEffect("GET", path, { cookie: adminCookie }).pipe(
          Effect.flatMap(resJson),
          Effect.map((rows) => rows as SubmissionSummary[]),
        );

      const inbox = yield* list("/api/admin/submissions");
      expect(inbox.some((row) => row.email === "jane@example.com")).toBe(true);
      expect(inbox.some((row) => row.email === "spam-row@example.com")).toBe(false);
      expect(inbox.every((row) => row.spam_reason === null)).toBe(true);

      const spam = yield* list("/api/admin/submissions?spam=true");
      expect(spam.map((row) => row.email)).toContain("spam-row@example.com");
      expect(spam.every((row) => row.spam_reason !== null)).toBe(true);
    }),
  );

  it.effect(
    "admin: a submission can be marked as spam and put back",
    Effect.fnUntraced(function* () {
      yield* Effect.tryPromise(() =>
        testDb.query(
          `insert into app_public.contact_submissions (name, email, instrument, format)
           values ('Real Row', 'real-row@example.com', 'drums', 'in-person')`,
        ),
      );
      const list = (path: string) =>
        reqEffect("GET", path, { cookie: adminCookie }).pipe(
          Effect.flatMap(resJson),
          Effect.map((rows) => rows as SubmissionSummary[]),
        );
      const findRow = (rows: SubmissionSummary[]) =>
        rows.find((row) => row.email === "real-row@example.com");

      const inbox = yield* list("/api/admin/submissions");
      const row = findRow(inbox);
      expect(row).toBeDefined();
      expect(row?.spam_reason).toBe(null);

      const marked = yield* reqEffect("PATCH", `/api/admin/submissions/${row!.id}/spam`, {
        body: { is_spam: true },
        cookie: adminCookie,
      });
      expect(marked.status).toBe(200);

      // The row left the inbox and joined the spam list.
      const afterMark = yield* list("/api/admin/submissions");
      expect(findRow(afterMark)).toBeUndefined();
      const spamList = yield* list("/api/admin/submissions?spam=true");
      expect(findRow(spamList)?.spam_reason).toBe("marked by the teacher");

      // Putting it back returns it to the inbox.
      const unmarked = yield* reqEffect("PATCH", `/api/admin/submissions/${row!.id}/spam`, {
        body: { is_spam: false },
        cookie: adminCookie,
      });
      expect(unmarked.status).toBe(200);

      const afterUnmark = yield* list("/api/admin/submissions");
      expect(findRow(afterUnmark)?.spam_reason).toBe(null);
      const spamAfter = yield* list("/api/admin/submissions?spam=true");
      expect(findRow(spamAfter)).toBeUndefined();
    }),
  );

  it.effect(
    "public: the contact form refuses an option outside the form's, and a call without a phone",
    Effect.fnUntraced(function* () {
      const base = {
        name: "Jane Doe",
        email: "bad-option@example.com",
        contact_methods: ["email"],
      };
      const badInstrument = yield* reqEffect("POST", "/api/contact", {
        body: { ...base, instrument: "kazoo", format: "online" },
      });
      expect(badInstrument.status).toBe(400);
      const badFormat = yield* reqEffect("POST", "/api/contact", {
        body: { ...base, instrument: "guitar", format: "carrier-pigeon" },
      });
      expect(badFormat.status).toBe(400);
      const valid = { ...base, instrument: "guitar", format: "online" };
      const noMethod = yield* reqEffect("POST", "/api/contact", {
        body: { ...valid, contact_methods: [] },
      });
      expect(noMethod.status).toBe(400);
      const callWithoutPhone = yield* reqEffect("POST", "/api/contact", {
        body: { ...valid, contact_methods: ["call"], phone: " " },
      });
      expect(callWithoutPhone.status).toBe(400);
    }),
  );

  it.effect(
    "admin: working hours reject invalid times and read back what was saved",
    Effect.fnUntraced(function* () {
      const path = "/api/admin/working-hours";
      const weekday = { start: "09:00", end: "17:00" };
      const hours = { 0: null, 1: weekday, 2: weekday, 3: null, 4: weekday, 5: weekday, 6: null };
      for (const day of [
        { start: "17:00", end: "09:00" },
        { start: "9am", end: "17:00" },
      ]) {
        const rejected = yield* reqEffect("POST", path, {
          cookie: adminCookie,
          body: { ...hours, 3: day },
        });
        expect(rejected.status).toBe(400);
      }
      expect((yield* reqEffect("POST", path, { cookie: adminCookie, body: hours })).status).toBe(
        200,
      );
      expect(yield* resJson(yield* reqEffect("GET", path, { cookie: adminCookie }))).toEqual(hours);
    }),
  );

  it.effect(
    "admin: recurring prepaid payments validate, enqueue, and upsert idempotently",
    Effect.fnUntraced(function* () {
      const path = `/api/admin/students/${studentId}/monthly-payments`;
      expect((yield* reqEffect("GET", path)).status).toBe(401);
      expect((yield* reqEffect("GET", path, { cookie: studentCookie })).status).toBe(403);

      const rateResponse = yield* reqEffect("POST", "/api/admin/student-rates", {
        cookie: adminCookie,
        body: {
          student_id: studentId,
          rate_cents: 18000,
          lesson_duration_minutes: 60,
          location_type: "online",
          billing_model: "monthly_prepaid",
        },
      });
      expect(rateResponse.status).toBe(200);
      const rate = yield* resJson(rateResponse);

      const invalidMonth = yield* reqEffect("POST", path, {
        cookie: adminCookie,
        body: {
          billing_month: "2026-08-02",
          amount_cents: 18000,
          paid_at: "2026-07-28T15:00:00.000Z",
        },
      });
      expect(invalidMonth.status).toBe(400);

      const noSchedule = yield* reqEffect("POST", path, {
        cookie: adminCookie,
        body: {
          billing_month: "2026-08-01",
          amount_cents: 18000,
          paid_at: "2026-07-28T15:00:00.000Z",
        },
      });
      expect(noSchedule.status).toBe(409);

      const scheduleResponse = yield* reqEffect(
        "POST",
        `/api/admin/students/${studentId}/recurring-schedules`,
        {
          cookie: adminCookie,
          body: {
            student_rate_id: rate.id,
            day_of_week: 2,
            local_start_time: "16:30",
            timezone: "America/Chicago",
            starts_on: "2026-08-01",
            ends_on: null,
            active: true,
          },
        },
      );
      expect(scheduleResponse.status).toBe(200);
      const schedule = yield* resJson(scheduleResponse);

      const monthStatus = (month: string) =>
        reqEffect("GET", `/api/admin/monthly-payments?month=${month}`, {
          cookie: adminCookie,
        }).pipe(
          Effect.flatMap(resJson),
          Effect.map((rows: MonthlyPaymentStatus[]) =>
            rows.find((row) => row.student_id === studentId),
          ),
        );
      expect((yield* monthStatus("2026-08-01"))?.payment).toBeNull();
      expect(yield* monthStatus("2026-07-01")).toBeUndefined();
      expect(
        (yield* reqEffect("GET", "/api/admin/monthly-payments?month=2026-08-02", {
          cookie: adminCookie,
        })).status,
      ).toBe(400);

      const paymentBody = {
        billing_month: "2026-08-01",
        amount_cents: 18000,
        paid_at: "2026-07-28T15:00:00.000Z",
        notes: "August prepaid lessons",
      };
      const firstResponse = yield* reqEffect("POST", path, {
        cookie: adminCookie,
        body: paymentBody,
      });
      expect(firstResponse.status).toBe(200);
      const first = yield* resJson(firstResponse);
      expect(first.generation_status).toBe("pending");
      expect((yield* monthStatus("2026-08-01"))?.payment?.id).toBe(first.id);

      const secondResponse = yield* reqEffect("POST", path, {
        cookie: adminCookie,
        body: paymentBody,
      });
      expect(secondResponse.status).toBe(200);
      const second = yield* resJson(secondResponse);
      expect(second.id).toBe(first.id);

      const paymentsResponse = yield* reqEffect("GET", path, { cookie: adminCookie });
      expect(paymentsResponse.status).toBe(200);
      const payments = yield* resJson(paymentsResponse);
      expect(
        payments.filter(
          (payment: { billing_month: string }) => payment.billing_month === "2026-08-01",
        ),
      ).toHaveLength(1);

      const jobs = yield* Effect.tryPromise(() =>
        testDb.query(
          `select jobs.id, jobs.payload
             from graphile_worker._private_jobs jobs
             join graphile_worker._private_tasks tasks on tasks.id = jobs.task_id
             where tasks.identifier = 'lessons__generate_prepaid_period'
               and jobs.payload ->> 'studentId' = $1
               and jobs.payload ->> 'billingMonth' = $2`,
          [first.student_id, "2026-08-01"],
        ),
      );
      expect(jobs.rows).toHaveLength(1);
      expect(jobs.rows[0].payload).toEqual({
        studentId: first.student_id,
        billingMonth: "2026-08-01",
        // The admin who recorded the payment, who gets no lesson-change notice.
        actorId: expect.any(String),
      });

      yield* runWorkerJob("lessons__generate_prepaid_period", {
        studentId: first.student_id,
        billingMonth: "2026-08-01",
      });

      const generated = yield* Effect.tryPromise(() =>
        testDb.query(
          `select id, recurrence_date, scheduled_at, recurring_schedule_id
             from app_public.lessons
            where recurring_schedule_id = $1
            order by recurrence_date`,
          [schedule.id],
        ),
      );
      expect(generated.rows).toHaveLength(4);

      yield* runWorkerJob("lessons__generate_prepaid_period", {
        studentId: first.student_id,
        billingMonth: "2026-08-01",
      });
      const generatedAgain = yield* Effect.tryPromise(() =>
        testDb.query(
          `select count(*)::integer as count
             from app_public.lessons
            where recurring_schedule_id = $1`,
          [generated.rows[0].recurring_schedule_id],
        ),
      );
      expect(generatedAgain.rows[0].count).toBe(4);

      const paymentState = yield* Effect.tryPromise(() =>
        testDb.query(
          `select generation_status, generated_at
             from app_public.monthly_payments
            where id = $1`,
          [first.id],
        ),
      );
      expect(paymentState.rows[0].generation_status).toBe("generated");
      expect(paymentState.rows[0].generated_at).not.toBeNull();
    }),
  );

  it.effect(
    "authorization: access control",
    Effect.fnUntraced(function* () {
      const unauth = yield* reqEffect("GET", "/api/courses");
      expect(unauth.status).toBe(401);

      const studentAdmin = yield* reqEffect("GET", "/api/admin/courses", { cookie: studentCookie });
      expect(studentAdmin.status).toBe(403);

      const meNoAuth = yield* reqEffect("GET", "/api/me");
      expect(meNoAuth.status).toBe(200);
      expect((yield* resJson(meNoAuth)).user).toBeNull();
    }),
  );

  it.effect(
    "recurring schedules require an admin and a monthly prepaid rate",
    Effect.fnUntraced(function* () {
      const path = `/api/admin/students/${studentId}/recurring-schedules`;
      expect((yield* reqEffect("GET", path)).status).toBe(401);
      expect((yield* reqEffect("GET", path, { cookie: studentCookie })).status).toBe(403);

      const singleRateResponse = yield* reqEffect("POST", "/api/admin/student-rates", {
        cookie: adminCookie,
        body: {
          student_id: studentId,
          rate_cents: 12000,
          lesson_duration_minutes: 60,
          location_type: "studio",
          billing_model: "single_booking",
        },
      });
      expect(singleRateResponse.status).toBe(200);
      const singleRate = yield* resJson(singleRateResponse);
      const scheduleBody = {
        student_rate_id: singleRate.id,
        day_of_week: 2,
        local_start_time: "16:30",
        timezone: "America/Chicago",
        starts_on: "2026-07-01",
        active: true,
      };
      expect(
        (yield* reqEffect("POST", path, { cookie: adminCookie, body: scheduleBody })).status,
      ).toBe(409);

      // The student has no family, so they pay for their own booking. The lesson stays scheduled,
      // so its time is far past the now-relative slots that later tests book.
      const bookingResponse = yield* reqEffect("POST", "/api/my-lessons/book", {
        cookie: studentCookie,
        body: {
          scheduled_at: "2090-01-10T22:30:00.000Z",
          duration_minutes: 60,
          location_type: "studio",
        },
      });
      expect(bookingResponse.status).toBe(200);
      // A pay-per-lesson booking holds the slot and sends the payer to Checkout for the deposit.
      expect((yield* resJson(bookingResponse))._tag).toBe("PayDeposit");
      // Stripe reports the paid Checkout Session to the webhook, with the metadata the booking
      // gave the session; the lesson, its deposit and its bill follow.
      expect(
        (yield* reqEffect("GET", "/api/testing/pay-booking-deposit?username=student1")).status,
      ).toBe(200);
      const confirmed = yield* Effect.tryPromise(() =>
        testDb.query(
          `select id as lesson_id from app_public.lessons
            where student_id = $1 and scheduled_at = '2090-01-10T22:30:00.000Z'`,
          [studentId],
        ),
      );
      expect(confirmed.rows).toHaveLength(1);
      // The deposit is held and the lesson has no bill: the bill is made when staff complete it.
      const booked = yield* Effect.tryPromise(() =>
        testDb.query(
          `select d.amount_cents, d.status as deposit_status,
                  (select count(*)::int from app_public.bill_line_items where lesson_id = d.lesson_id) as bills
             from app_public.lesson_deposits d
            where d.lesson_id = $1`,
          [confirmed.rows[0].lesson_id],
        ),
      );
      expect(booked.rows).toEqual([{ amount_cents: 2000, deposit_status: "held", bills: 0 }]);
    }),
  );

  it.effect(
    "a lesson has no bill until staff complete it, and deleting a completed lesson cancels its bill",
    Effect.fnUntraced(function* () {
      const created = yield* Effect.tryPromise(() =>
        testDb.query(
          `select id from app_private.really_create_user($1::citext, $2, null, true, $3::citext, $4)`,
          ["admin_booked", "Admin Booked", "admin_booked@test.com", "password123"],
        ),
      );
      const bookedStudentId: string = created.rows[0].id;
      for (const rate of [
        { location_type: "studio", rate_cents: 9000, billing_model: "single_booking" },
        { location_type: "online", rate_cents: 8000, billing_model: "monthly_prepaid" },
      ]) {
        const response = yield* reqEffect("POST", "/api/admin/student-rates", {
          cookie: adminCookie,
          body: { student_id: bookedStudentId, lesson_duration_minutes: 60, ...rate },
        });
        expect(response.status).toBe(200);
      }

      const schedule = Effect.fnUntraced(function* (scheduledAt: string, locationType: string) {
        const response = yield* reqEffect("POST", "/api/admin/lessons", {
          cookie: adminCookie,
          body: {
            student_id: bookedStudentId,
            scheduled_at: scheduledAt,
            duration_minutes: 60,
            location_type: locationType,
          },
        });
        expect(response.status).toBe(200);
        const lesson: { id: string } = yield* resJson(response);
        return lesson.id;
      });
      const billFor = (lessonId: string) =>
        Effect.tryPromise(() =>
          testDb.query(
            `select b.payer_id, b.status, b.total_cents,
                    (select count(*)::int from app_public.lesson_deposits d where d.lesson_id = $1) as deposits
               from app_public.bill_line_items bli
               join app_public.bills b on b.id = bli.bill_id
              where bli.lesson_id = $1`,
            [lessonId],
          ),
        ).pipe(Effect.map((result) => result.rows));

      const cancelled = yield* schedule("2027-02-02T22:00:00.000Z", "studio");
      const deleted = yield* schedule("2027-02-09T22:00:00.000Z", "studio");
      const prepaid = yield* schedule("2027-02-16T22:00:00.000Z", "online");

      // Scheduling bills nothing, and a cancel owes nothing.
      expect(yield* billFor(cancelled)).toEqual([]);
      const cancel = yield* reqEffect("POST", `/api/admin/lessons/${cancelled}/cancel`, {
        cookie: adminCookie,
        body: {},
      });
      expect(cancel.status).toBe(200);
      expect(yield* billFor(cancelled)).toEqual([]);

      const complete = (lessonId: string) =>
        reqEffect("POST", `/api/admin/lessons/${lessonId}/complete`, { cookie: adminCookie });
      // A pay-per-lesson lesson is billed at completion; a lesson inside a monthly plan is not.
      expect((yield* complete(deleted)).status).toBe(200);
      expect(yield* billFor(deleted)).toEqual([
        { payer_id: bookedStudentId, status: "issued", total_cents: 9000, deposits: 0 },
      ]);
      expect((yield* complete(prepaid)).status).toBe(200);
      expect(yield* billFor(prepaid)).toEqual([]);

      const deletedBill = yield* Effect.tryPromise(() =>
        testDb.query(`select bill_id from app_public.bill_line_items where lesson_id = $1`, [
          deleted,
        ]),
      );
      const remove = yield* reqEffect("DELETE", `/api/admin/lessons/${deleted}`, {
        cookie: adminCookie,
      });
      expect(remove.status).toBe(200);
      const afterDelete = yield* Effect.tryPromise(() =>
        testDb.query(`select status from app_public.bills where id = $1`, [
          deletedBill.rows[0].bill_id,
        ]),
      );
      expect(afterDelete.rows).toEqual([{ status: "cancelled" }]);
    }),
  );

  describe("cancel and reschedule move the deposit (docs/design/paid-booking.md)", () => {
    const hour = 3_600_000;
    // Each test books its own times, far apart, because a slot is free of every student's lessons.
    const at = (daysAhead: number, hoursAhead = 0) =>
      new Date(Math.floor(Date.now() / hour) * hour + daysAhead * 24 * hour + hoursAhead * hour);

    /**
     * A pay-per-lesson student with a paid deposit: the hold is confirmed the way the Stripe
     * webhook confirms it, so the lesson, the deposit and the bill exist as they do after payment.
     */
    const paidLesson = (name: string, scheduledAt: Date) =>
      Effect.gen(function* () {
        const username = `test_${name}`;
        const created = yield* Effect.tryPromise(() =>
          testDb.query(
            `select id from app_private.really_create_user($1::citext, $2, null, true, $3::citext, $4)`,
            [username, username, `${username}@test.com`, "password123"],
          ),
        );
        const student: string = created.rows[0].id;
        const rate = yield* reqEffect("POST", "/api/admin/student-rates", {
          cookie: adminCookie,
          body: {
            student_id: student,
            rate_cents: 9000,
            lesson_duration_minutes: 60,
            location_type: "studio",
            billing_model: "single_booking",
          },
        });
        expect(rate.status).toBe(200);
        const login = yield* reqEffect("POST", "/api/login", {
          body: { id: username, password: "password123" },
        });
        const cookie = getCookie(login)!;
        const paymentIntent = `pi_${name}`;
        const hold = yield* Effect.tryPromise(() =>
          testDb.query(
            `insert into app_public.booking_holds
               (student_id, booked_by, scheduled_at, duration_minutes, location_type, deposit_cents, expires_at)
             values ($1, $1, $2, 60, 'studio', 2000, now() + interval '31 minutes')
             returning id`,
            [student, scheduledAt],
          ),
        );
        const confirmed = yield* Effect.tryPromise(() =>
          testDb.query(`select lesson_id from app_private.confirm_booking_hold($1, $2)`, [
            hold.rows[0].id,
            paymentIntent,
          ]),
        );
        // A taken slot confirms into credit, with no lesson.
        expect(confirmed.rows[0].lesson_id, `${scheduledAt.toISOString()} is taken`).not.toBeNull();
        return { student, cookie, paymentIntent, lessonId: confirmed.rows[0].lesson_id as string };
      });

    const rows = (text: string, values: unknown[]) =>
      Effect.tryPromise(() => testDb.query(text, values)).pipe(Effect.map((result) => result.rows));

    /** The lesson, its deposit, how many bills name it (none until it is completed), and the payer's credit. */
    const state = (lessonId: string, student: string) =>
      Effect.gen(function* () {
        const [lesson] = yield* rows(
          `select l.status, l.scheduled_at,
                  d.status as deposit_status, d.refund_method, d.stripe_refund_id,
                  (select count(*)::int from app_public.lesson_deposits where lesson_id = l.id) as deposits,
                  (select count(*)::int from app_public.bill_line_items bli
                    where bli.lesson_id = l.id) as bills
             from app_public.lessons l
             join app_public.lesson_deposits d on d.lesson_id = l.id
            where l.id = $1`,
          [lessonId],
        );
        const credits = yield* rows(
          `select amount_cents from app_public.credits where payer_id = $1 order by created_at`,
          [student],
        );
        return { lesson, credits: credits.map((credit) => credit.amount_cents as number) };
      });

    it.effect(
      "a student who cancels 24 h or more ahead gets the deposit back as account credit",
      Effect.fnUntraced(function* () {
        const paid = yield* paidLesson("cancel_early", at(5, 10));
        const cancel = yield* reqEffect("POST", `/api/my-lessons/${paid.lessonId}/cancel`, {
          cookie: paid.cookie,
          body: {},
        });
        expect(cancel.status).toBe(200);
        const after = yield* state(paid.lessonId, paid.student);
        expect(after.lesson).toMatchObject({
          status: "cancelled",
          deposit_status: "refunded",
          refund_method: "credit",
          stripe_refund_id: null,
          bills: 0,
        });
        expect(after.credits).toEqual([2000]);
      }),
    );

    it.effect(
      "a student who cancels less than 24 h ahead leaves the deposit with the teacher and owes nothing more",
      Effect.fnUntraced(function* () {
        const paid = yield* paidLesson("cancel_late", at(0, 4));
        const cancel = yield* reqEffect("POST", `/api/my-lessons/${paid.lessonId}/cancel`, {
          cookie: paid.cookie,
          body: {},
        });
        expect(cancel.status).toBe(200);
        const after = yield* state(paid.lessonId, paid.student);
        expect(after.lesson).toMatchObject({
          status: "cancelled",
          deposit_status: "captured",
          refund_method: null,
          bills: 0,
        });
        expect(after.credits).toEqual([]);
      }),
    );

    it.effect(
      "a student who reschedules 24 h or more ahead keeps the same deposit, with no new payment",
      Effect.fnUntraced(function* () {
        const paid = yield* paidLesson("move_early", at(6, 10));
        const before = yield* rows(
          `select id from app_public.lesson_deposits where lesson_id = $1`,
          [paid.lessonId],
        );
        const target = at(7, 14);
        const move = yield* reqEffect("POST", `/api/my-lessons/${paid.lessonId}/reschedule`, {
          cookie: paid.cookie,
          body: { scheduled_at: target.toISOString() },
        });
        expect(move.status).toBe(200);
        const after = yield* state(paid.lessonId, paid.student);
        expect(after.lesson).toMatchObject({
          status: "scheduled",
          deposit_status: "held",
          deposits: 1,
          bills: 0,
        });
        expect(after.lesson.scheduled_at.toISOString()).toBe(target.toISOString());
        expect(
          yield* rows(`select id from app_public.lesson_deposits where lesson_id = $1`, [
            paid.lessonId,
          ]),
        ).toEqual(before);
        expect(after.credits).toEqual([]);
      }),
    );

    it.effect(
      "a student cannot reschedule less than 24 h ahead: the late-cancel rule applies and no deposit is taken",
      Effect.fnUntraced(function* () {
        const paid = yield* paidLesson("move_late", at(0, 5));
        const move = yield* reqEffect("POST", `/api/my-lessons/${paid.lessonId}/reschedule`, {
          cookie: paid.cookie,
          body: { scheduled_at: at(8, 10).toISOString() },
        });
        expect(move.status).toBe(409);
        const after = yield* state(paid.lessonId, paid.student);
        expect(after.lesson).toMatchObject({ status: "scheduled", deposit_status: "held" });
        // Cancelling instead applies the late-cancel rule: the teacher keeps the deposit.
        const cancel = yield* reqEffect("POST", `/api/my-lessons/${paid.lessonId}/cancel`, {
          cookie: paid.cookie,
          body: {},
        });
        expect(cancel.status).toBe(200);
        expect((yield* state(paid.lessonId, paid.student)).lesson.deposit_status).toBe("captured");
      }),
    );

    it.effect(
      "staff must choose how a cancelled lesson's deposit returns, and a card refund asks Stripe",
      Effect.fnUntraced(function* () {
        const paid = yield* paidLesson("staff_card", at(9, 10));
        const noChoice = yield* reqEffect("POST", `/api/admin/lessons/${paid.lessonId}/cancel`, {
          cookie: adminCookie,
          body: {},
        });
        expect(noChoice.status).toBe(400);
        expect((yield* state(paid.lessonId, paid.student)).lesson.status).toBe("scheduled");

        const offer = yield* reqEffect("GET", `/api/admin/lessons/${paid.lessonId}/deposit`, {
          cookie: adminCookie,
        });
        expect(yield* resJson(offer)).toEqual({
          deposit: { amount_cents: 2000, paid_by_card: true },
        });

        const cancel = yield* reqEffect("POST", `/api/admin/lessons/${paid.lessonId}/cancel`, {
          cookie: adminCookie,
          body: { deposit: "card" },
        });
        expect(cancel.status).toBe(200);
        const after = yield* state(paid.lessonId, paid.student);
        // The stored id is what the faked Stripe answered for this payment intent.
        expect(after.lesson).toMatchObject({
          status: "cancelled",
          deposit_status: "refunded",
          refund_method: "card",
          stripe_refund_id: `re_fake_${paid.paymentIntent}`,
          bills: 0,
        });
        expect(after.credits).toEqual([]);
      }),
    );

    it.effect(
      "staff can return the deposit as account credit instead",
      Effect.fnUntraced(function* () {
        const paid = yield* paidLesson("staff_credit", at(10, 10));
        const cancel = yield* reqEffect("POST", `/api/admin/lessons/${paid.lessonId}/cancel`, {
          cookie: adminCookie,
          body: { deposit: "credit" },
        });
        expect(cancel.status).toBe(200);
        const after = yield* state(paid.lessonId, paid.student);
        expect(after.lesson).toMatchObject({
          status: "cancelled",
          deposit_status: "refunded",
          refund_method: "credit",
          stripe_refund_id: null,
          bills: 0,
        });
        expect(after.credits).toEqual([2000]);
      }),
    );

    it.effect(
      "cancelling again finishes a card refund that Stripe never confirmed",
      Effect.fnUntraced(function* () {
        const paid = yield* paidLesson("staff_retry", at(11, 10));
        // The state a cancel leaves when Stripe fails after the commit.
        yield* rows(
          `update app_public.lesson_deposits
              set status = 'refunded', refund_method = 'card' where lesson_id = $1
           returning id`,
          [paid.lessonId],
        );
        yield* rows(
          `update app_public.lessons set status = 'cancelled' where id = $1 returning id`,
          [paid.lessonId],
        );
        const retry = yield* reqEffect("POST", `/api/admin/lessons/${paid.lessonId}/cancel`, {
          cookie: adminCookie,
          body: { deposit: "card" },
        });
        expect(retry.status).toBe(200);
        expect((yield* state(paid.lessonId, paid.student)).lesson.stripe_refund_id).toBe(
          `re_fake_${paid.paymentIntent}`,
        );
        const again = yield* reqEffect("POST", `/api/admin/lessons/${paid.lessonId}/cancel`, {
          cookie: adminCookie,
          body: { deposit: "card" },
        });
        expect(again.status).toBe(409);
      }),
    );

    it.effect(
      "staff cannot delete a lesson that holds a deposit",
      Effect.fnUntraced(function* () {
        const paid = yield* paidLesson("staff_delete", at(12, 10));
        const remove = yield* reqEffect("DELETE", `/api/admin/lessons/${paid.lessonId}`, {
          cookie: adminCookie,
        });
        expect(remove.status).toBe(409);
        expect((yield* state(paid.lessonId, paid.student)).lesson.deposit_status).toBe("held");
      }),
    );

    it.effect(
      "a reschedule and a staff booking refuse a time under a live hold, and a lesson may move within its own time",
      Effect.fnUntraced(function* () {
        const paid = yield* paidLesson("slots", at(13, 10));
        const other = yield* paidLesson("slots_holder", at(13, 15));
        yield* rows(
          `insert into app_public.booking_holds
             (student_id, booked_by, scheduled_at, duration_minutes, location_type, deposit_cents, expires_at)
           values ($1, $1, $2, 60, 'studio', 2000, now() + interval '31 minutes') returning id`,
          [other.student, at(14, 10)],
        );

        const ontoHold = yield* reqEffect("POST", `/api/my-lessons/${paid.lessonId}/reschedule`, {
          cookie: paid.cookie,
          body: { scheduled_at: at(14, 10).toISOString() },
        });
        expect(ontoHold.status).toBe(409);

        const staffOntoHold = yield* reqEffect("POST", "/api/admin/lessons", {
          cookie: adminCookie,
          body: {
            student_id: paid.student,
            scheduled_at: at(14, 10).toISOString(),
            duration_minutes: 60,
            location_type: "studio",
          },
        });
        expect(staffOntoHold.status).toBe(400);

        const ontoLesson = yield* reqEffect("POST", `/api/my-lessons/${paid.lessonId}/reschedule`, {
          cookie: paid.cookie,
          body: { scheduled_at: at(13, 15).toISOString() },
        });
        expect(ontoLesson.status).toBe(409);

        const shifted = yield* reqEffect("POST", `/api/my-lessons/${paid.lessonId}/reschedule`, {
          cookie: paid.cookie,
          body: { scheduled_at: new Date(at(13, 10).getTime() + 30 * 60_000).toISOString() },
        });
        expect(shifted.status).toBe(200);
      }),
    );
  });

  it.effect(
    "a removal that leaves a student without a parent billing contact answers 409 with the SQL message",
    Effect.fnUntraced(function* () {
      const makeUser = (username: string, role: string) =>
        Effect.tryPromise(async () => {
          const result = await testDb.query(
            `select * from app_private.really_create_user($1::citext, $2, null, true, $3::citext, $4)`,
            [username, username, `${username}@test.com`, `${username}123`],
          );
          await testDb.query(`update app_public.users set role = $1 where id = $2`, [
            role,
            result.rows[0].id,
          ]);
          return result.rows[0].id as string;
        });
      const ownerId = yield* makeUser("bc_api_owner", "admin");
      const guardianId = yield* makeUser("bc_api_parent", "parent");
      const kidId = yield* makeUser("bc_api_kid", "student");

      const familyId = yield* Effect.tryPromise(async () => {
        const family = await testDb.query(
          `insert into app_public.families (slug, name) values ('bc-api-family', 'Billing API Family') returning id`,
        );
        await testDb.query(
          `insert into app_public.family_memberships (family_id, user_id, is_owner, is_billing_contact)
           values ($1, $2, true, false), ($1, $3, false, true), ($1, $4, false, false)`,
          [family.rows[0].id, ownerId, guardianId, kidId],
        );
        return family.rows[0].id as string;
      });
      expect(familyId).toBeTruthy();

      const login = yield* reqEffect("POST", "/api/login", {
        body: { id: "bc_api_owner", password: "bc_api_owner123" },
      });
      expect(login.status).toBe(200);
      const cookie = getCookie(login)!;

      const remove = yield* reqEffect("POST", "/api/family/remove-member", {
        body: { user_id: guardianId },
        cookie,
      });
      expect(remove.status).toBe(409);
      expect(yield* resJson(remove)).toEqual({
        _tag: "Conflict",
        message: "A family needs a parent as its billing contact before it can have students",
        reason: "related_data",
      });
    }),
  );

  it.effect(
    "effective-student: parent acts as selected child for writes and reads",
    Effect.fnUntraced(function* () {
      const parentResult = yield* Effect.tryPromise(() =>
        testDb.query(
          `select * from app_private.really_create_user($1::citext, $2, null, true, $3::citext, $4)`,
          ["parent1", "Test Parent", "parent1@test.com", "parent123"],
        ),
      );
      const parentId = parentResult.rows[0].id;
      yield* Effect.tryPromise(() =>
        testDb.query(`update app_public.users set role = 'parent' where id = $1`, [parentId]),
      );
      const parentPrimaryEmail = "parent1.preferred@test.com";
      yield* Effect.tryPromise(() =>
        testDb.query(`update app_public.user_emails set is_primary = false where user_id = $1`, [
          parentId,
        ]),
      );
      yield* Effect.tryPromise(() =>
        testDb.query(
          `insert into app_public.user_emails (user_id, email, is_verified, is_primary) values ($1, $2::citext, true, true), ($1, $3::citext, true, false)`,
          [parentId, parentPrimaryEmail, "parent1.secondary@test.com"],
        ),
      );

      const childResult = yield* Effect.tryPromise(() =>
        testDb.query(
          `select * from app_private.really_create_user($1::citext, $2, null, true, $3::citext, $4)`,
          ["child1", "Test Child", "child1@test.com", "child123"],
        ),
      );
      const childId = childResult.rows[0].id;
      yield* Effect.tryPromise(() =>
        testDb.query(`update app_public.users set role = 'student' where id = $1`, [childId]),
      );

      const familyResult = yield* Effect.tryPromise(() =>
        testDb.query(`insert into app_public.families (slug, name) values ($1, $2) returning id`, [
          "test-family",
          "Test Family",
        ]),
      );
      const familyId = familyResult.rows[0].id;

      yield* Effect.tryPromise(() =>
        testDb.query(
          `insert into app_public.family_memberships (family_id, user_id, is_owner, is_billing_contact) values ($1, $2, true, true), ($1, $3, false, false)`,
          [familyId, parentId, childId],
        ),
      );

      const parentLoginRes = yield* reqEffect("POST", "/api/login", {
        body: { id: "parent1", password: "parent123" },
      });
      expect(parentLoginRes.status).toBe(200);
      const parentCookie = getCookie(parentLoginRes)!;
      expect(parentCookie).toBeTruthy();

      const createChild = yield* reqEffect("POST", "/api/create-child", {
        body: { name: "New Child" },
        cookie: parentCookie,
      });
      expect(createChild.status).toBe(200);
      const createdChild: { id: string } = yield* resJson(createChild);
      const afterCreate = yield* reqEffect("GET", "/api/me", { cookie: parentCookie });
      const afterCreateMe = yield* resJson(afterCreate);
      expect(afterCreateMe.activeStudentId).toBe(createdChild.id);

      const setActive = yield* reqEffect("POST", "/api/switch-active-student", {
        body: { student_id: childId },
        cookie: parentCookie,
      });
      expect(setActive.status).toBe(200);

      const meRes = yield* reqEffect("GET", "/api/me", { cookie: parentCookie });
      expect(meRes.status).toBe(200);
      const me = yield* resJson(meRes);
      expect(me.isParent).toBe(true);
      expect(me.activeStudentId).toBe(childId);
      expect(me.familyStudents.length).toBeGreaterThanOrEqual(1);
      expect(me.user.email).toBe(parentPrimaryEmail);

      const sessionResult = yield* Effect.tryPromise(() =>
        testDb.query("select id from app_private.sessions where cookie_id = $1", [
          cookieIdFromToken(parentCookie),
        ]),
      );
      const [{ runApiEffect }, { Auth }] = yield* Effect.promise(() =>
        Promise.all([import("./apiHandler.js"), import("../services/auth.js")]),
      );
      const directMe = yield* Effect.promise(() =>
        runApiEffect(
          Auth.use((authService) =>
            authService
              .me(sessionResult.rows[0].id, parentId, childId)
              .pipe(withAuthContext(sessionResult.rows[0].id)),
          ),
        ),
      );
      expect(me).toEqual(directMe);

      const notationTracks = [{ index: 0, name: "Piano", short_name: "Pno", is_percussion: false }];
      const material = yield* Effect.tryPromise(() =>
        testDb.query(
          `insert into app_public.materials (title, original_filename, storage_key, mime_type, file_size, visibility, notation_tracks) values ($1, $2, $3, $4, $5, $6, $7::jsonb) returning id`,
          [
            "Twinkle Twinkle",
            "twinkle.gp5",
            "/data/twinkle.gp5",
            "application/octet-stream",
            2048,
            "course",
            JSON.stringify(notationTracks),
          ],
        ),
      );

      yield* Effect.tryPromise(() =>
        testDb.query(
          `insert into app_public.student_materials (student_id, material_id) values ($1, $2)`,
          [childId, (material.rows[0] as any).id],
        ),
      );

      const materialId = (material.rows[0] as any).id;

      const practiceLog = yield* reqEffect("POST", "/api/practice-logs", {
        body: { material_id: materialId, status: "practiced", notes: "Good session" },
        cookie: parentCookie,
      });
      expect(practiceLog.status).toBe(200);
      const log = yield* resJson(practiceLog);
      expect(log.student_id).toBe(childId);
      expect(log.material_id).toBe(materialId);

      const playback = yield* reqEffect("POST", `/api/assignments/${materialId}/playback`, {
        body: { seconds: 42 },
        cookie: parentCookie,
      });
      expect(playback.status).toBe(200);
      const pb = yield* resJson(playback);
      expect(pb.material_id).toBe(materialId);
      expect(pb.listened_seconds).toBe(42);

      const review = yield* reqEffect("POST", `/api/assignments/${materialId}/reviews`, {
        body: { stars: 3 },
        cookie: parentCookie,
      });
      expect(review.status).toBe(200);
      const rev = yield* resJson(review);
      expect(rev.material_id).toBe(materialId);
      expect(rev.stars).toBe(3);

      const noteRes = yield* reqEffect("PUT", `/api/assignments/${materialId}/notes`, {
        body: { body: "Need more work on section B" },
        cookie: parentCookie,
      });
      expect(noteRes.status).toBe(200);
      const note = yield* resJson(noteRes);
      expect(note.student_id).toBe(childId);
      expect(note.material_id).toBe(materialId);
      expect(note.body).toBe("Need more work on section B");

      const msgRes = yield* reqEffect("POST", "/api/messages", {
        body: { body: "Hello from parent acting as child" },
        cookie: parentCookie,
      });
      expect(msgRes.status).toBe(200);
      const msg = yield* resJson(msgRes);
      expect(msg.sender_id).toBe(childId);
      expect(msg.body).toBe("Hello from parent acting as child");

      const assignRes = yield* reqEffect("GET", "/api/assignments", { cookie: parentCookie });
      expect(assignRes.status).toBe(200);
      const assignList = yield* resJson(assignRes);
      expect(assignList.length).toBeGreaterThanOrEqual(1);
      const assigned = assignList.find((m: any) => m.id === materialId);
      expect(assigned).toBeTruthy();

      const notesGet = yield* reqEffect("GET", `/api/assignments/${materialId}/notes`, {
        cookie: parentCookie,
      });
      expect(notesGet.status).toBe(200);
      const notesBody = yield* resJson(notesGet);
      expect(notesBody.student_id).toBe(childId);

      const msgs = yield* reqEffect("GET", "/api/messages", { cookie: parentCookie });
      expect(msgs.status).toBe(200);
      const msgList = yield* resJson(msgs);
      expect(msgList.some((m: any) => m.sender_id === childId)).toBe(true);

      // The teacher writes to the child. The parent, acting for the child, reads and clears it.
      const teacherResult = yield* Effect.tryPromise(() =>
        testDb.query(
          `select * from app_private.really_create_user($1::citext, $2, null, true, $3::citext, $4)`,
          ["teacher1", "Test Teacher", "teacher1@test.com", "teacher123"],
        ),
      );
      const teacherId = teacherResult.rows[0].id;
      yield* Effect.tryPromise(() =>
        testDb.query(`update app_public.users set role = 'teacher' where id = $1`, [teacherId]),
      );
      const sendToChild = (body: string) =>
        Effect.tryPromise(() =>
          testDb.query(
            `insert into app_public.messages (sender_id, recipient_id, body) values ($1, $2, $3) returning id`,
            [teacherId, childId, body],
          ),
        ).pipe(Effect.map((result) => result.rows[0].id as string));
      const isRead = (messageId: string) =>
        Effect.tryPromise(() =>
          testDb.query(`select is_read from app_public.messages where id = $1`, [messageId]),
        ).pipe(Effect.map((result) => result.rows[0].is_read as boolean));

      const toChild = yield* sendToChild("Practise your scales");
      const listed = yield* resJson(
        yield* reqEffect("GET", "/api/messages", { cookie: parentCookie }),
      );
      expect(listed.find((m: any) => m.id === toChild)?.is_read).toBe(false);
      const readByParent = yield* reqEffect("PATCH", `/api/messages/${toChild}`, {
        body: { is_read: true },
        cookie: parentCookie,
      });
      expect(readByParent.status).toBe(200);
      expect(yield* isRead(toChild)).toBe(true);

      // Acting for no one, the same parent no longer clears the child's messages.
      const notActing = yield* sendToChild("Bring your book");
      yield* Effect.tryPromise(() =>
        testDb.query(`update app_private.sessions set active_student_id = null where id = $1`, [
          sessionResult.rows[0].id,
        ]),
      );
      yield* reqEffect("PATCH", `/api/messages/${notActing}`, {
        body: { is_read: true },
        cookie: parentCookie,
      });
      expect(yield* isRead(notActing)).toBe(false);

      yield* Effect.tryPromise(() =>
        testDb.query("delete from app_public.users where id = $1", [teacherId]),
      );
      yield* Effect.tryPromise(() =>
        testDb.query("delete from app_public.student_materials where material_id = $1", [
          materialId,
        ]),
      );
      yield* Effect.tryPromise(() =>
        testDb.query("delete from app_public.materials where id = $1", [materialId]),
      );
      yield* Effect.tryPromise(() =>
        testDb.query("delete from app_public.family_memberships where family_id = $1", [familyId]),
      );
      yield* Effect.tryPromise(() =>
        testDb.query("delete from app_public.families where id = $1", [familyId]),
      );
      yield* Effect.tryPromise(() =>
        testDb.query("delete from app_private.sessions where user_id = $1", [parentId]),
      );
      yield* Effect.tryPromise(() =>
        testDb.query("delete from app_private.sessions where user_id = $1", [childId]),
      );
      yield* Effect.tryPromise(() =>
        testDb.query("delete from app_public.users where id = $1", [childId]),
      );
      yield* Effect.tryPromise(() =>
        testDb.query("delete from app_public.users where id = $1", [parentId]),
      );
    }),
  );
  it.live(
    "delivers a change to the signed-in user it concerns over /api/events",
    () =>
      Effect.gen(function* () {
        const { handleApiRequest } = yield* Effect.promise(() => import("./apiHandler.js"));
        const res = yield* Effect.promise(() =>
          handleApiRequest(
            new Request(`${TEST_ROOT_URL}/api/events`, {
              headers: { Cookie: `session=${studentCookie}` },
            }),
          ),
        );
        expect(res.status).toBe(200);
        const body = res.body;
        if (body === null) return yield* Effect.die("the events response has no body");

        const received = Stream.fromReadableStream({
          evaluate: () => body,
          onError: (cause) => cause,
        }).pipe(
          Stream.decodeText,
          Stream.filter((chunk) => chunk.startsWith("data: ")),
          // The first message says the stream is listening, so one write after it is delivered.
          Stream.tap((chunk) =>
            chunk.includes(`"subscribed"`)
              ? Effect.promise(() =>
                  testDb.query(
                    `insert into app_private.realtime_events (topic, event, subject) values ('rt:messages', 'insert', $1)`,
                    [studentId],
                  ),
                )
              : Effect.void,
          ),
          Stream.take(2),
          Stream.runCollect,
        );

        const messages = yield* received.pipe(Effect.timeout("10 seconds"));
        expect(messages).toStrictEqual([
          `data: ${JSON.stringify({ event: "subscribed", queryKeys: [[]] })}\n\n`,
          `data: ${JSON.stringify({ queryKeys: [["messages"], ["dashboard"]] })}\n\n`,
        ]);
      }),
    30_000,
  );

  it.effect(
    "serves family billing only to the family that pays it",
    () =>
      Effect.gen(function* () {
        const query = (text: string, values: ReadonlyArray<unknown>) =>
          Effect.promise(() => testDb.query(text, [...values]));
        const makeUser = Effect.fn(function* (username: string, role: string) {
          const created = yield* query(
            `select id from app_private.really_create_user($1::citext, $2, null, true, $3::citext, $4)`,
            [username, username, `${username}@test.com`, `${username}123`],
          );
          const id: string = created.rows[0].id;
          yield* query(`update app_public.users set role = $1 where id = $2`, [role, id]);
          const login = yield* reqEffect("POST", "/api/login", {
            body: { id: username, password: `${username}123` },
          });
          return { id, cookie: getCookie(login) ?? "" };
        });
        const makeFamily = Effect.fn(function* (slug: string, payerId: string) {
          const family = yield* query(
            `insert into app_public.families (slug, name) values ($1, $2) returning id`,
            [slug, slug],
          );
          yield* query(
            `insert into app_public.family_memberships (family_id, user_id, is_owner, is_billing_contact) values ($1, $2, true, true)`,
            [family.rows[0].id, payerId],
          );
        });

        const payer = yield* makeUser("fam_http_payer", "parent");
        const otherPayer = yield* makeUser("fam_http_other", "parent");
        const teacher = yield* makeUser("fam_http_teacher", "teacher");
        yield* makeFamily("fam-http-payer", payer.id);
        yield* makeFamily("fam-http-other", otherPayer.id);
        const bill = yield* query(
          `insert into app_public.bills (payer_id, bill_number, billing_period_start, billing_period_end, due_date, subtotal_cents, discount_cents, tax_cents, total_cents, status)
           values ($1, app_public.next_bill_number(), '2026-07-01', '2026-07-31', '2026-07-15', 5000, 0, 0, 5000, 'draft') returning id`,
          [payer.id],
        );
        const billId: string = bill.rows[0].id;
        yield* query(
          `update app_public.bills set status = 'issued', issued_at = now() where id = $1`,
          [billId],
        );
        const payment = yield* query(
          `insert into app_public.payments (payer_id, payment_number, amount_cents, method, received_at)
           values ($1, app_public.next_payment_number(), 5000, 'check', now()) returning id`,
          [payer.id],
        );
        const paymentId: string = payment.rows[0].id;

        const lists = [
          "/api/my-bills",
          "/api/my-bills/bills",
          "/api/my-bills/payments",
          "/api/my-bills/credits",
        ];
        const records = [
          `/api/my-bills/bills/${billId}`,
          `/api/my-bills/bills/${billId}/pdf`,
          `/api/my-bills/payments/${paymentId}`,
          `/api/my-bills/payments/${paymentId}/receipt`,
        ];
        const statuses = (paths: ReadonlyArray<string>, cookie?: string) =>
          Effect.forEach(paths, (path) =>
            reqEffect("GET", path, { cookie }).pipe(Effect.map((res) => [path, res.status])),
          );
        const all = [...lists, ...records];

        expect(yield* statuses(all)).toEqual(all.map((path) => [path, 401]));
        expect(yield* statuses(all, teacher.cookie)).toEqual(all.map((path) => [path, 403]));
        expect(yield* statuses(records, otherPayer.cookie)).toEqual(
          records.map((path) => [path, 404]),
        );
        const otherBills = yield* reqEffect("GET", "/api/my-bills/bills", {
          cookie: otherPayer.cookie,
        }).pipe(Effect.flatMap(resJson));
        expect(otherBills).toEqual([]);

        // Paying online needs the payBills capability: staff hold none, the payer does. An amount
        // under half the open balance is refused with 400 before any payment page is made, so
        // the 403s below are the role check alone.
        const checkout = (cookie: string) =>
          reqEffect("POST", `/api/my-bills/bills/${billId}/checkout`, {
            cookie,
            body: { amount_cents: 100 },
          }).pipe(Effect.map((res) => res.status));
        expect(yield* checkout(teacher.cookie)).toBe(403);
        expect(yield* checkout(adminCookie)).toBe(403);
        expect(yield* checkout(payer.cookie)).toBe(400);

        // The payer reads every one of the same URLs, so the refusals above come from access rules.
        expect(yield* statuses(all, payer.cookie)).toEqual(all.map((path) => [path, 200]));
        const payerBills = yield* reqEffect("GET", "/api/my-bills/bills", {
          cookie: payer.cookie,
        }).pipe(Effect.flatMap(resJson));
        expect(payerBills.map((row: { id: string }) => row.id)).toEqual([billId]);
      }),
    60_000,
  );

  // An admin's bad request is a 4xx, never a database error answered as 500: an update that names
  // no field is a 400 before any SQL runs, an id that matches no row is a 404, and a row that refers
  // to a missing one is a 409 (a foreign-key violation).
  it.effect("admin writes answer 4xx for no fields and unknown ids", () =>
    Effect.gen(function* () {
      const id = "00000000-0000-0000-0000-000000000000";
      const cases = [
        ["PATCH", `/api/admin/courses/${id}`, {}, 400],
        ["PATCH", `/api/admin/modules/${id}`, {}, 400],
        ["PATCH", `/api/admin/billing/discounts/${id}`, {}, 400],
        ["PATCH", `/api/admin/lessons/${id}`, {}, 400],
        ["PATCH", `/api/admin/courses/${id}`, { title: "Renamed" }, 404],
        ["PATCH", `/api/admin/modules/${id}`, { title: "Renamed" }, 404],
        ["PATCH", `/api/admin/lessons/${id}`, { duration_minutes: 30 }, 404],
        ["DELETE", `/api/admin/lessons/${id}`, undefined, 404],
        ["POST", `/api/admin/lessons/${id}/notes`, { notes: "Scales" }, 409],
      ] as const;
      const statuses = yield* Effect.forEach(cases, ([method, path, body]) =>
        reqEffect(method, path, { cookie: adminCookie, body }).pipe(
          Effect.map((res) => [method, path, res.status]),
        ),
      );
      expect(statuses).toEqual(cases.map(([method, path, , status]) => [method, path, status]));
    }),
  );

  // Only an admin changes a role, through the route. A teacher is refused by the admin guard, an
  // admin cannot change their own role, and a parent who is billing contact of a family with a
  // student answers 409 at commit.
  it.effect("an admin sets a person's role through the API", () =>
    Effect.gen(function* () {
      const createRoleUser = async (username: string, role: string) => {
        const r = await testDb.query<{ id: string }>(
          `select * from app_private.really_create_user($1::citext, $2, null, true, $3::citext, $4)`,
          [username, "Role Test", `${username}@test.com`, `${username}123`],
        );
        await testDb.query(`update app_public.users set role = $1 where id = $2`, [
          role,
          r.rows[0].id,
        ]);
        return r.rows[0].id;
      };
      const kidId = yield* Effect.tryPromise(() => createRoleUser("role_api_kid", "student"));
      yield* Effect.tryPromise(() => createRoleUser("role_api_teacher", "teacher"));
      const teacherLogin = yield* reqEffect("POST", "/api/login", {
        body: { id: "role_api_teacher", password: "role_api_teacher123" },
      });
      const teacherCookie = getCookie(teacherLogin)!;
      const adminRow = yield* Effect.tryPromise(() =>
        testDb.query<{ id: string }>(`select id from app_public.users where username = 'admin'`),
      );
      const adminId = adminRow.rows[0].id;

      const promote = yield* reqEffect("PATCH", `/api/admin/people/${kidId}/role`, {
        cookie: adminCookie,
        body: { role: "parent" },
      });
      expect(promote.status).toBe(200);
      expect(yield* resJson(promote)).toEqual({ id: kidId, role: "parent" });

      const byTeacher = yield* reqEffect("PATCH", `/api/admin/people/${kidId}/role`, {
        cookie: teacherCookie,
        body: { role: "admin" },
      });
      expect(byTeacher.status).toBe(403);

      const ownRole = yield* reqEffect("PATCH", `/api/admin/people/${adminId}/role`, {
        cookie: adminCookie,
        body: { role: "teacher" },
      });
      expect(ownRole.status).toBe(400);

      const billingParentId = yield* Effect.tryPromise(() =>
        createRoleUser("role_api_billing", "parent"),
      );
      const familyId = yield* Effect.tryPromise(() =>
        testDb.query<{ id: string }>(
          `insert into app_public.families (slug, name) values ('role-api-family', 'Role API Family') returning id`,
        ),
      );
      const memberId = yield* Effect.tryPromise(() => createRoleUser("role_api_member", "student"));
      yield* Effect.tryPromise(() =>
        testDb.query(
          `insert into app_public.family_memberships (family_id, user_id, is_owner, is_billing_contact)
           values ($1, $2, true, true), ($1, $3, false, false)`,
          [familyId.rows[0].id, billingParentId, memberId],
        ),
      );
      const leaveParent = yield* reqEffect("PATCH", `/api/admin/people/${billingParentId}/role`, {
        cookie: adminCookie,
        body: { role: "teacher" },
      });
      expect(leaveParent.status).toBe(409);
    }),
  );

  // The free-members list's two actions, over HTTP: what the admin's browser is told, and that a
  // teacher, who can read the People page, can do neither.
  it.effect("an admin admits a free member and adds them to a family through the API", () =>
    Effect.gen(function* () {
      const createAccount = (username: string, role: string | null) =>
        Effect.tryPromise(async () => {
          const r = await testDb.query<{ id: string }>(
            `select * from app_private.really_create_user($1::citext, $2, null, true, $3::citext, $4)`,
            [username, "Free Test", `${username}@test.com`, `${username}123`],
          );
          await testDb.query(`update app_public.users set role = $1 where id = $2`, [
            role,
            r.rows[0].id,
          ]);
          return r.rows[0].id;
        });
      const memberId = yield* createAccount("free_api_member", null);
      yield* createAccount("free_api_teacher", "teacher");
      const teacherLogin = yield* reqEffect("POST", "/api/login", {
        body: { id: "free_api_teacher", password: "free_api_teacher123" },
      });
      const teacherCookie = getCookie(teacherLogin)!;
      const family = yield* Effect.tryPromise(() =>
        testDb.query<{ id: string }>(
          `insert into app_public.families (slug, name) values ('free-api-family', 'Free API Family') returning id`,
        ),
      );
      const addToFamily = (cookie: string) =>
        reqEffect("PATCH", `/api/admin/people/${memberId}/family`, {
          cookie,
          body: { family_id: family.rows[0].id },
        });
      const admit = (cookie: string) =>
        reqEffect("PATCH", `/api/admin/people/${memberId}/admit`, {
          cookie,
          body: { role: "parent" },
        });

      expect((yield* addToFamily(teacherCookie)).status).toBe(403);
      expect((yield* admit(teacherCookie)).status).toBe(403);

      expect((yield* addToFamily(adminCookie)).status).toBe(200);
      const repeat = yield* addToFamily(adminCookie);
      expect(repeat.status).toBe(409);
      expect(yield* resJson(repeat)).toMatchObject({
        _tag: "Conflict",
        message: "That account is already a member",
      });

      const admitted = yield* admit(adminCookie);
      expect(admitted.status).toBe(200);
      expect(yield* resJson(admitted)).toEqual({ id: memberId, role: "parent" });
    }),
  );

  // The person endpoint serves each account's families and lessons to staff. A teacher reads it,
  // and a student is refused by the Staff guard.
  it.effect("the person endpoint serves families and lessons to staff and refuses a student", () =>
    Effect.gen(function* () {
      const createPerson = (username: string, role: string) =>
        Effect.tryPromise(async () => {
          const r = await testDb.query<{ id: string }>(
            `select * from app_private.really_create_user($1::citext, $2, null, true, $3::citext, $4)`,
            [username, "Person Test", `${username}@test.com`, `${username}123`],
          );
          await testDb.query(`update app_public.users set role = $1 where id = $2`, [
            role,
            r.rows[0].id,
          ]);
          return r.rows[0].id;
        });
      const loginCookie = (username: string) =>
        reqEffect("POST", "/api/login", {
          body: { id: username, password: `${username}123` },
        }).pipe(Effect.map((res) => getCookie(res)!));

      const parentId = yield* createPerson("person_api_parent", "parent");
      const kidId = yield* createPerson("person_api_kid", "student");
      yield* createPerson("person_api_teacher", "teacher");
      const family = yield* Effect.tryPromise(() =>
        testDb.query<{ id: string }>(
          `insert into app_public.families (slug, name) values ('person-api-family', 'Person API Family') returning id`,
        ),
      );
      const familyId = family.rows[0]!.id;
      yield* Effect.tryPromise(() =>
        testDb.query(
          `insert into app_public.family_memberships (family_id, user_id, is_owner, is_billing_contact)
           values ($1, $2, true, true), ($1, $3, false, false)`,
          [familyId, parentId, kidId],
        ),
      );
      const lesson = yield* Effect.tryPromise(() =>
        testDb.query<{ id: string }>(
          `insert into app_public.lessons (student_id, scheduled_at, duration_minutes, location_type, status)
           values ($1, now() + interval '7 days', 30, 'online', 'scheduled') returning id`,
          [kidId],
        ),
      );
      const lessonId = lesson.rows[0]!.id;

      const teacherCookie = yield* loginCookie("person_api_teacher");
      const kidCookie = yield* loginCookie("person_api_kid");

      const parentPage = yield* reqEffect("GET", `/api/admin/people/${parentId}`, {
        cookie: adminCookie,
      });
      expect(parentPage.status).toBe(200);
      const parentBody = (yield* resJson(parentPage)) as {
        families: { id: string; name: string; is_owner: boolean; is_billing_contact: boolean }[];
      };
      expect(parentBody.families).toEqual([
        {
          id: familyId,
          name: "Person API Family",
          is_owner: true,
          is_billing_contact: true,
        },
      ]);

      const kidPage = yield* reqEffect("GET", `/api/admin/people/${kidId}`, {
        cookie: adminCookie,
      });
      const kidBody = (yield* resJson(kidPage)) as { lessons: { id: string }[] };
      expect(kidBody.lessons.map((l) => l.id)).toContain(lessonId);

      const byTeacher = yield* reqEffect("GET", `/api/admin/people/${kidId}`, {
        cookie: teacherCookie,
      });
      expect(byTeacher.status).toBe(200);

      const byStudent = yield* reqEffect("GET", `/api/admin/people/${parentId}`, {
        cookie: kidCookie,
      });
      expect(byStudent.status).toBe(403);
    }),
  );

  it.effect("a student saves a practice take and lists it; staff read it; others cannot", () =>
    Effect.gen(function* () {
      const material = yield* Effect.tryPromise(() =>
        testDb.query<{ id: string }>(
          `insert into app_public.materials (title, original_filename, storage_key, mime_type, file_size, visibility)
           values ('Take Piece', 'take.gp5', $1, 'application/octet-stream', 1, 'course') returning id`,
          [`/data/${crypto.randomUUID()}.gp5`],
        ),
      );
      const materialId = material.rows[0]!.id;
      const take = {
        material_id: materialId,
        bpm: 96,
        subdivision: 2,
        notes_heard: 40,
        on_time_pct: 82.5,
        mean_offset_ms: -14.2,
        spread_ms: 21.7,
      };

      const anonymous = yield* reqEffect("POST", "/api/practice-takes", { body: take });
      expect(anonymous.status).toBe(401);

      const invalid = yield* reqEffect("POST", "/api/practice-takes", {
        body: { ...take, on_time_pct: 140 },
        cookie: studentCookie,
      });
      expect(invalid.status).toBe(400);

      const saved = yield* reqEffect("POST", "/api/practice-takes", {
        body: take,
        cookie: studentCookie,
      });
      expect(saved.status).toBe(200);
      const row = yield* resJson(saved);
      expect(row).toMatchObject({ ...take, student_id: studentId });

      const listed = yield* reqEffect("GET", `/api/practice-takes?material_id=${materialId}`, {
        cookie: studentCookie,
      });
      expect(listed.status).toBe(200);
      const listedRows = (yield* resJson(listed)) as { id: string }[];
      expect(listedRows.map((r) => r.id)).toEqual([row.id]);

      const byStaff = yield* reqEffect(
        "GET",
        `/api/practice-takes?material_id=${materialId}&student_id=${studentId}`,
        { cookie: adminCookie },
      );
      expect(((yield* resJson(byStaff)) as { id: string }[]).map((r) => r.id)).toEqual([row.id]);

      // Another student, not a free member, so the empty answer is the family rule's.
      yield* Effect.tryPromise(() =>
        testDb.query(
          `select app_private.admit_user(id) from app_private.really_create_user('take_other'::citext, 'Take Other', null, true, 'take_other@test.com'::citext, 'take_other123')`,
        ),
      );
      const otherLogin = yield* reqEffect("POST", "/api/login", {
        body: { id: "take_other", password: "take_other123" },
      });
      const otherCookie = getCookie(otherLogin)!;
      const byOther = yield* reqEffect(
        "GET",
        `/api/practice-takes?material_id=${materialId}&student_id=${studentId}`,
        { cookie: otherCookie },
      );
      expect(byOther.status).toBe(200);
      expect(yield* resJson(byOther)).toEqual([]);
    }),
  );

  it.effect("a focus report records on a live session and answers success after sign-out", () =>
    Effect.gen(function* () {
      yield* Effect.tryPromise(() =>
        testDb.query(
          `select app_private.really_create_user('focus_reporter', 'Focus Reporter', null, true, 'focus_reporter@test.com', 'focus_reporter123')`,
        ),
      );
      const login = yield* reqEffect("POST", "/api/login", {
        body: { id: "focus_reporter", password: "focus_reporter123" },
      });
      expect(login.status).toBe(200);
      const cookie = getCookie(login)!;
      const tab = crypto.randomUUID();
      const report = (focused: boolean, cookie?: string) =>
        reqEffect("POST", "/api/push/focus", { body: { tab, focused }, cookie });

      expect((yield* report(true, cookie)).status).toBe(200);
      const focused = yield* Effect.tryPromise(() =>
        testDb.query(`select 1 from app_private.sessions where focused_tab = $1`, [tab]),
      );
      expect(focused.rowCount).toBe(1);

      // A closing tab's last report can arrive after its session ended.
      yield* reqEffect("POST", "/api/logout", { cookie });
      expect((yield* report(false, cookie)).status).toBe(200);
      expect((yield* report(false)).status).toBe(200);
    }),
  );
});
