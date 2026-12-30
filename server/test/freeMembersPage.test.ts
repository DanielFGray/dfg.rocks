import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { Effect } from "effect";
import { Forbidden } from "@danielfgray/stompbox/http";
import { Sessions } from "../services/sessions.js";
import { loadFreeMembersPage } from "../../server/freeMembersPage.js";
import { runApiEffect } from "./apiHandler.js";

/**
 * The free-members view carries the matched contact submissions, which the capability policy
 * gates to "administer": an admin reads the page, a teacher is refused, so no caller without
 * "administer" receives a member's matched submissions.
 */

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

beforeAll(async () => {
  ownerPool = new pg.Pool({ connectionString: forceIpv4(requiredEnv("DATABASE_URL")) });
});

afterAll(async () => {
  await ownerPool.end();
});

const createSessionFor = (role: string) =>
  runApiEffect(
    Effect.gen(function* () {
      const created = yield* Effect.tryPromise(() =>
        ownerPool.query<{ id: string }>(
          `select id from app_private.really_create_user($1::citext, $1, null, true, $2::citext, $3)`,
          [`freepage_${role}_${runId}`, `freepage-${role}-${runId}@test.com`, "freepage123"],
        ),
      );
      const id = created.rows[0]!.id;
      if (role !== "free") {
        yield* Effect.tryPromise(() =>
          ownerPool.query(`update app_public.users set role = $1 where id = $2`, [role, id]),
        );
      }
      return yield* Sessions.use((sessions) => sessions.createSession(id));
    }),
  );

describe("the free-members page data", () => {
  it("answers an admin and refuses a teacher", async () => {
    const admin = await createSessionFor("admin");
    const page = await runApiEffect(loadFreeMembersPage(admin.token));
    expect(Array.isArray(page.members)).toBe(true);

    const teacher = await createSessionFor("teacher");
    const refusal = await runApiEffect(Effect.flip(loadFreeMembersPage(teacher.token)));
    expect(refusal).toBeInstanceOf(Forbidden);
  });
});
