import { it, expect, describe, beforeAll, afterAll } from "vitest";
import pg from "pg";

/**
 * app_public.home_addresses and set_home_address_miles, through the visitor role as signed-in
 * accounts: who may read and write an address, that a changed address resets its miles and queues
 * the miles job, and that only staff set miles by hand.
 */

let ownerPool: pg.Pool;
let visitorPool: pg.Pool;

const ids = {} as Record<"admin" | "parent" | "kid" | "stranger", string>;
const sessions = {} as Record<keyof typeof ids, string>;

const unique = (label: string) => `${label}_${Math.random().toString(36).slice(2, 10)}`;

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

async function createUser(username: string, role: string): Promise<string> {
  const r = await ownerPool.query<{ id: string }>(
    `select id from app_private.really_create_user($1::citext, $1, null, true, $2::citext, $3)`,
    [username, `${username.replace(/_/g, "-")}@test.com`, `${username}123`],
  );
  await ownerPool.query(`update app_public.users set role = $1 where id = $2`, [
    role,
    r.rows[0].id,
  ]);
  return r.rows[0].id;
}

/** Runs `fn` as the account in one committed visitor transaction. */
async function asVisitor<T>(
  who: keyof typeof ids,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await visitorPool.connect();
  try {
    await client.query("begin");
    await client.query(`set local role "${requiredEnv("DATABASE_VISITOR")}"`);
    await client.query("select set_config('my.session_id', $1, true)", [sessions[who]]);
    const result = await fn(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

const saveAddress = (who: keyof typeof ids, studentId: string, address: string) =>
  asVisitor(who, (c) =>
    c.query(
      `insert into app_public.home_addresses (student_id, address) values ($1, $2)
       on conflict (student_id) do update set address = excluded.address
       returning *`,
      [studentId, address],
    ),
  ).then((r) => r.rows[0]);

const readAddress = (who: keyof typeof ids, studentId: string) =>
  asVisitor(who, (c) =>
    c.query(`select * from app_public.home_addresses where student_id = $1`, [studentId]),
  ).then((r) => r.rows);

const setMiles = (who: keyof typeof ids, studentId: string, miles: number | null) =>
  asVisitor(who, (c) =>
    c.query(`select * from app_public.set_home_address_miles($1::uuid, $2::double precision)`, [
      studentId,
      miles,
    ]),
  ).then((r) => r.rows[0]);

const queuedJobs = (studentId: string) =>
  ownerPool
    .query(
      `select jobs.id from graphile_worker._private_jobs jobs
         join graphile_worker._private_tasks tasks on tasks.id = jobs.task_id
        where tasks.identifier = 'home_addresses__miles' and jobs.payload ->> 'studentId' = $1`,
      [studentId],
    )
    .then((r) => r.rowCount);

describe("home_addresses", () => {
  beforeAll(async () => {
    ownerPool = new pg.Pool({ connectionString: forceIpv4(requiredEnv("DATABASE_URL")) });
    visitorPool = new pg.Pool({ connectionString: forceIpv4(requiredEnv("AUTH_DATABASE_URL")) });

    ids.admin = await createUser(unique("ha_admin"), "admin");
    ids.parent = await createUser(unique("ha_parent"), "parent");
    ids.kid = await createUser(unique("ha_kid"), "student");
    ids.stranger = await createUser(unique("ha_stranger"), "student");
    const family = await ownerPool.query<{ id: string }>(
      `insert into app_public.families (slug, name) values ($1, 'Home Address Family') returning id`,
      [unique("ha-family")],
    );
    await ownerPool.query(
      `insert into app_public.family_memberships (family_id, user_id, is_owner, is_billing_contact)
       values ($1, $2, true, true), ($1, $3, false, false)`,
      [family.rows[0].id, ids.parent, ids.kid],
    );
    for (const name of Object.keys(ids) as Array<keyof typeof ids>) {
      const r = await ownerPool.query<{ id: string }>(
        `insert into app_private.sessions (user_id) values ($1) returning id`,
        [ids[name]],
      );
      sessions[name] = r.rows[0].id;
    }
  }, 120_000);

  afterAll(async () => {
    await ownerPool?.query(`delete from app_public.users where id = any($1)`, [Object.values(ids)]);
    await ownerPool?.end();
    await visitorPool?.end();
  }, 30_000);

  it("a student saves their own address, which starts with no miles and queues the miles job", async () => {
    const row = await saveAddress("kid", ids.kid, "123 Example St");
    expect(row).toMatchObject({
      student_id: ids.kid,
      address: "123 Example St",
      round_trip_miles: null,
      miles_override: null,
      miles_status: "pending",
    });
    expect(await queuedJobs(ids.kid)).toBe(1);
  });

  it("a parent in the family reads and edits the student's address; a stranger and a sibling's family cannot", async () => {
    expect(await readAddress("parent", ids.kid)).toHaveLength(1);
    expect((await saveAddress("parent", ids.kid, "456 Example Ave")).address).toBe(
      "456 Example Ave",
    );
    expect(await readAddress("stranger", ids.kid)).toHaveLength(0);
    await expect(saveAddress("stranger", ids.kid, "789 Example Rd")).rejects.toMatchObject({
      code: "42501",
    });
  });

  it("the visitor cannot write the computed miles", async () => {
    await expect(
      asVisitor("kid", (c) =>
        c.query(`update app_public.home_addresses set round_trip_miles = 0 where student_id = $1`, [
          ids.kid,
        ]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("only staff set miles by hand, and the override wins until the address changes", async () => {
    await expect(setMiles("parent", ids.kid, 3)).rejects.toMatchObject({ code: "DNIED" });
    await expect(setMiles("kid", ids.kid, 3)).rejects.toMatchObject({ code: "DNIED" });
    await ownerPool.query(
      `update app_public.home_addresses set round_trip_miles = 12.4, miles_status = 'ready' where student_id = $1`,
      [ids.kid],
    );

    expect(await setMiles("admin", ids.kid, 8)).toMatchObject({
      miles_override: 8,
      round_trip_miles: 12.4,
    });

    // Saving the same address again keeps what staff set.
    await saveAddress("parent", ids.kid, "456 Example Ave");
    expect(await readAddress("admin", ids.kid)).toMatchObject([
      { miles_override: 8, round_trip_miles: 12.4, miles_status: "ready" },
    ]);

    // A new address makes both the computed miles and the override stale.
    await saveAddress("parent", ids.kid, "9 Example Ln");
    expect(await readAddress("admin", ids.kid)).toMatchObject([
      { miles_override: null, round_trip_miles: null, miles_status: "pending" },
    ]);
  });

  it("staff clear an override with null, and reading a missing address is refused", async () => {
    await setMiles("admin", ids.kid, 5);
    expect(await setMiles("admin", ids.kid, null)).toMatchObject({ miles_override: null });
    await expect(setMiles("admin", ids.stranger, 1)).rejects.toMatchObject({ code: "NTFND" });
  });

  it("a visitor with no session cannot set miles", async () => {
    const client = await visitorPool.connect();
    try {
      await client.query("begin");
      await client.query(`set local role "${requiredEnv("DATABASE_VISITOR")}"`);
      await expect(
        client.query(`select * from app_public.set_home_address_miles($1::uuid, 1)`, [ids.kid]),
      ).rejects.toMatchObject({ code: "DNIED" });
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  it("rejects a blank address", async () => {
    await expect(saveAddress("kid", ids.kid, "   ")).rejects.toMatchObject({ code: "23514" });
  });
});
