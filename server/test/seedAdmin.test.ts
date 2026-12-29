import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { sqlSession, unique } from "./sqlSession.js";

/** scripts/seed-admin.ts, run as an operator runs it, on a database with no such account. */

const db = sqlSession();
const username = unique("seed_admin");
const email = `${username.replace(/_/g, "-")}@test.com`;
const password = "seed-admin-password";

const seed = () =>
  promisify(execFile)("bun", ["scripts/seed-admin.ts"], {
    env: {
      ...process.env,
      ADMIN_USERNAME: username,
      ADMIN_EMAIL: email,
      ADMIN_PASSWORD: password,
    },
  });

describe("seed-admin", () => {
  afterAll(async () => {
    await db.owner.query(`delete from app_public.users where username = $1`, [username]);
    await db.end();
  });

  it("creates an admin who can log in, and leaves it alone on a second run", async () => {
    await seed();
    await seed();

    const { rows } = await db.owner.query(
      `select u.role, u.is_verified
         from app_private.login($1::citext, $2) s
         join app_public.users u on u.id = s.user_id`,
      [email, password],
    );
    expect(rows).toEqual([{ role: "admin", is_verified: true }]);
  });
});
