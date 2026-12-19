import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { handleApiRequest } from "./apiHandler.js";

// The unsubscribe link of a notice email. A mailbox provider's one-click unsubscribe (RFC 8058)
// posts the List-Unsubscribe URL a form body, with no session, CSRF header or JSON.

const runId = Math.random().toString(36).slice(2, 8);
let pool: pg.Pool;
let userId: string;
let token: string;

beforeAll(async () => {
  const url = new URL(requiredEnv("DATABASE_URL"));
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  pool = new pg.Pool({ connectionString: url.toString() });
  const username = `unsubscribe_${runId}`;
  const created = await pool.query(
    "select id from app_private.really_create_user($1::citext, $1, null, true, $2::citext, 'testpass')",
    [username, `${username}@example.invalid`],
  );
  userId = created.rows[0].id;
  token = (
    await pool.query("select notice_token from app_private.user_secrets where user_id = $1", [
      userId,
    ])
  ).rows[0].notice_token;
});

afterAll(async () => {
  await pool.query("delete from app_public.users where id = $1", [userId]);
  await pool.end();
});

const oneClick = (query: Record<string, string>) =>
  handleApiRequest(
    new Request(`http://localhost/api/notices/unsubscribe?${new URLSearchParams(query)}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
    }),
  );

const optOuts = async () =>
  (
    await pool.query(
      "select kind, channel from app_public.notice_opt_outs where user_id = $1",
      [userId],
    )
  ).rows;

describe("notice unsubscribe link", () => {
  it("refuses a wrong token and turns nothing off", async () => {
    const response = await oneClick({
      user: userId,
      kind: "message",
      channel: "email",
      token: "not-the-token",
    });
    expect(response.status).toBe(400);
    expect(await optOuts()).toEqual([]);
  });

  it("turns the email off for a mailbox provider's one-click post, and again without error", async () => {
    const link = { user: userId, kind: "message", channel: "email", token };
    expect((await oneClick(link)).status).toBe(200);
    expect((await oneClick(link)).status).toBe(200);
    expect(await optOuts()).toEqual([{ kind: "message", channel: "email" }]);
  });
});

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}
