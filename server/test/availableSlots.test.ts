import { expect, it, vi } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { applicationLayer } from "../runtime.js";
import { Worker } from "../../worker/worker.js";
import { sql } from "kysely";
import { ownerDb } from "@danielfgray/stompbox/visitor";
import type { DB } from "../../generated/db.js";
import { handleApiRequest } from "./apiHandler.js";
import { Sessions } from "../services/sessions.js";

const owner = ownerDb<DB>();

// The application's services, with no job runner, as the API test bridge provides them.
const testServices = applicationLayer.pipe(
  Layer.provideMerge(Layer.succeed(Worker, { isRunning: Effect.succeed(true) })),
);
const IdRow = Schema.Struct({ id: Schema.String });

// The calendar settings the service reads before it calls Google: a refresh token that marks the
// calendar as connected, and a cached access token, so no refresh request is made.
const calendarSettings = [
  ["gcal_refresh_token", "refresh-token"],
  ["gcal_access_token", "cached-token"],
  ["gcal_access_token_expires_at", Date.now() + 300_000],
  ["gcal_calendar_id", "primary"],
] as const;

const writeCalendarSettings = Effect.forEach(calendarSettings, ([key, value]) =>
  owner.exec((k) =>
    k
      .insertInto("app_private.admin_settings")
      .values({ key, value: JSON.stringify(value) })
      .onConflict((oc) =>
        oc.column("key").doUpdateSet((eb) => ({ value: eb.ref("excluded.value") })),
      ),
  ),
);

const clearCalendarSettings = owner.exec((k) =>
  k
    .deleteFrom("app_private.admin_settings")
    .where(
      "key",
      "in",
      calendarSettings.map(([key]) => key),
    ),
);

it.layer(testServices)("GET /api/available-slots", (test) => {
  test.effect("answers a Google 500 as a 502 whose body holds no Google text", () =>
    Effect.gen(function* () {
      const runId = Math.random().toString(36).slice(2, 8);
      const created = yield* owner.one(
        IdRow,
        (k) =>
          k
            .selectFrom(
              sql<{ id: string }>`
                app_private.really_create_user(
                  ${`slots_user_${runId}`}::citext,
                  'Slots User',
                  null,
                  true,
                  ${`slots_user_${runId}@test.dfg.rocks`}::citext,
                  'slots-password'
                )`.as("u"),
            )
            .select("id"),
      );
      const sessions = yield* Sessions;
      const { token } = yield* sessions.createSession(created.id);

      yield* Effect.acquireRelease(writeCalendarSettings, () =>
        clearCalendarSettings.pipe(Effect.orDie),
      );
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(
              async () => new Response("internal detail from google", { status: 500 }),
            ),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );

      const response = yield* Effect.promise(() =>
        handleApiRequest(
          new Request("http://dfg.test/api/available-slots?date=2026-07-14", {
            headers: { cookie: `session=${token}`, "x-requested-with": "dfg" },
          }),
        ),
      );

      expect(response.status).toBe(502);
      const body = yield* Effect.promise(() => response.text());
      expect(body).not.toContain("internal detail from google");
      expect(JSON.parse(body)).toEqual({
        _tag: "BadGateway",
        message: "Google Calendar request failed",
        upstreamStatus: 500,
      });
    }).pipe(Effect.scoped),
  );
});
