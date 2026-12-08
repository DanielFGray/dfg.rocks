// @ts-check
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import pg from "pg";
import { WorkerJobs } from "../worker.ts";
import { jobRun, workerTestRuntime } from "./jobs.ts";
import { testDatabaseEnv } from "../../scripts/testDatabase.ts";

// The miles job and the settings that start it. OpenRouteService answers from its fake, which
// places an address by its text: "N miles away" is N miles one way, "nowhere" is not found, and
// the home base text without a distance is the origin.

const runtime = workerTestRuntime();
const pool = new pg.Pool({ connectionString: testDatabaseEnv().DATABASE_URL });
const suffix = () => crypto.randomUUID().replaceAll("-", "").slice(0, 10);
/** @type {string} */
let studentId;

const setSettings = (/** @type {string} */ homeBase) =>
  pool.query(
    `insert into app_private.admin_settings (key, value) values ('mileage_settings', $1::jsonb)
     on conflict (key) do update set value = excluded.value`,
    [
      JSON.stringify({
        home_base_address: homeBase,
        free_radius_miles: 5,
        rate_per_mile_cents: 70,
      }),
    ],
  );

const saveAddress = (/** @type {string} */ address) =>
  pool.query(
    `insert into app_public.home_addresses (student_id, address) values ($1, $2)
     on conflict (student_id) do update set address = excluded.address`,
    [studentId, address],
  );

const runMiles = () =>
  runtime.runPromise(
    WorkerJobs.use((jobs) =>
      Effect.promise(() =>
        jobs.home_addresses__miles({ studentId }, jobRun("home_addresses__miles")),
      ),
    ),
  );

const row = async () =>
  (await pool.query("select * from app_public.home_addresses where student_id = $1", [studentId]))
    .rows[0];

beforeAll(async () => {
  const user = await pool.query(
    "select id from app_private.really_create_user($1::citext, 'Student Sam', null, true, $2::citext, 'testpass')",
    [`miles_${suffix()}`, `miles-${suffix()}@example.invalid`],
  );
  studentId = user.rows[0].id;
});

beforeEach(async () => {
  await pool.query("delete from app_public.home_addresses where student_id = $1", [studentId]);
});

afterAll(async () => {
  await pool.query("delete from app_public.users where id = $1", [studentId]);
  await pool.query("delete from app_private.admin_settings where key = 'mileage_settings'");
  await runtime.dispose();
  await pool.end();
});

describe("home_addresses__miles", () => {
  test("stores the round trip, twice the driving distance one way", async () => {
    await setSettings("1 Example Plaza");
    await saveAddress("123 Example St, 6.2 miles away");
    await runMiles();
    expect(await row()).toMatchObject({ round_trip_miles: 12.4, miles_status: "ready" });
  });

  test("marks an address OpenRouteService cannot find as failed", async () => {
    await setSettings("1 Example Plaza");
    await saveAddress("Nowhere Road");
    await runMiles();
    expect(await row()).toMatchObject({ round_trip_miles: null, miles_status: "failed" });
  });

  test("leaves the address pending while no home base is set", async () => {
    await setSettings("");
    await saveAddress("123 Example St, 6 miles away");
    await runMiles();
    expect(await row()).toMatchObject({ round_trip_miles: null, miles_status: "pending" });
  });

  test("keeps staff's override when it runs again", async () => {
    await setSettings("1 Example Plaza");
    await saveAddress("123 Example St, 6 miles away");
    await runMiles();
    await pool.query(
      "update app_public.home_addresses set miles_override = 4 where student_id = $1",
      [studentId],
    );
    await runMiles();
    expect(await row()).toMatchObject({
      round_trip_miles: 12,
      miles_override: 4,
      miles_status: "ready",
    });
  });
});

describe("home_addresses__miles_all", () => {
  test("queues the miles job for every stored address", async () => {
    await saveAddress("123 Example St");
    await pool.query(
      "delete from graphile_worker._private_jobs jobs using graphile_worker._private_tasks tasks where tasks.id = jobs.task_id and tasks.identifier = 'home_addresses__miles' and jobs.payload ->> 'studentId' = $1",
      [studentId],
    );
    await runtime.runPromise(
      WorkerJobs.use((jobs) =>
        Effect.promise(() =>
          jobs.home_addresses__miles_all({}, jobRun("home_addresses__miles_all")),
        ),
      ),
    );
    const queued = await pool.query(
      "select 1 from graphile_worker._private_jobs jobs join graphile_worker._private_tasks tasks on tasks.id = jobs.task_id where tasks.identifier = 'home_addresses__miles' and jobs.payload ->> 'studentId' = $1",
      [studentId],
    );
    expect(queued.rowCount).toBe(1);
  });
});
