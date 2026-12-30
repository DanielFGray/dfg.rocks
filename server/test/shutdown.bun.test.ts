// @entrypoint: bun test builds and closes the process graph itself.
/**
 * Stopping the server process: serveSite over the real application, closed as runMain closes it
 * on SIGTERM, while a browser holds its event stream open.
 */
import { afterAll, beforeAll, expect, it } from "bun:test";
import { createServer } from "node:net";
import * as BunServices from "@effect/platform-bun/BunServices";
import { Effect, Exit, Layer, Scope } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import pg from "pg";
import { testDatabaseEnv } from "../../scripts/testDatabase.js";
import { App } from "../app.js";
import { Site, serveSite } from "../shell/site.js";

// Nomad kills a task that has not exited 5 seconds after its stop signal, and a killed process
// runs no finalizer.
const PLATFORM_KILL_TIMEOUT = 5_000;

const originalEnv = { ...process.env };
let db: pg.Client;
let port: number;

beforeAll(async () => {
  port = await freePort();
  Object.assign(process.env, testDatabaseEnv(), { PORT: String(port), HOST: "127.0.0.1" });
  db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
});

afterAll(async () => {
  await db.end();
  process.env = originalEnv;
});

const site = Layer.effect(
  Site,
  Effect.map(App.make, (app) => ({
    api: app.api,
    endStreams: app.endStreams,
    pages: Effect.succeed(HttpServerResponse.empty({ status: 404 })),
  })),
).pipe(Layer.provide(BunServices.layer));

it("closes within the platform's kill timeout, ending event streams and database connections", async () => {
  const before = await backends();
  const scope = await Effect.runPromise(Scope.make());
  await Effect.runPromise(Layer.buildWithScope(serveSite(site, { host: "127.0.0.1" }), scope));

  const events = await openEventStream();
  // The application holds its pools, LISTEN connection and job runner.
  expect((await backends()).filter((pid) => !before.includes(pid)).length).toBeGreaterThan(0);

  const started = Date.now();
  await Effect.runPromise(Scope.close(scope, Exit.void));
  expect(Date.now() - started).toBeLessThan(PLATFORM_KILL_TIMEOUT);

  // The response ended, rather than broke off: the browser sees a finished stream and reconnects.
  await events.readToEnd();
  await expectNoNewBackends(before);
}, 60_000);

/**
 * Signs in through the testing API and reads the stream's first message, which the server sends
 * once it has subscribed: the stream is then open, and stays open until the server ends it.
 */
async function openEventStream() {
  const origin = `http://127.0.0.1:${port}`;
  const login = await fetch(`${origin}/api/testing/login?username=shutdown_stream&role=student`, {
    redirect: "manual",
  });
  const cookie = login.headers.getSetCookie()[0]?.split(";")[0];
  if (!cookie) throw new Error(`Testing login answered ${login.status} with no session`);
  const response = await fetch(`${origin}/api/events`, { headers: { cookie } });
  const reader = response.body!.getReader();
  const first = await reader.read();
  expect(response.status).toBe(200);
  expect(new TextDecoder().decode(first.value)).toStartWith('data: {"event":"subscribed"');
  return {
    readToEnd: async () => {
      while (!(await reader.read()).done);
    },
  };
}

/** The server processes connected to the test database, other than this query's own. */
async function backends() {
  const { rows } = await db.query<{ pid: number }>(
    `select pid from pg_stat_activity
     where datname = current_database()
       and pid <> pg_backend_pid()`,
  );
  return rows.map((row) => row.pid);
}

/** A closed connection's server process takes a moment to leave pg_stat_activity. */
async function expectNoNewBackends(before: number[]) {
  const opened = async () => (await backends()).filter((pid) => !before.includes(pid));
  const deadline = Date.now() + 2_000;
  while ((await opened()).length > 0 && Date.now() < deadline) await Bun.sleep(50);
  expect(await opened()).toEqual([]);
}

function freePort() {
  return new Promise<number>((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}
