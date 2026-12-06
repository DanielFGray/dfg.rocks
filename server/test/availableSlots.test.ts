import { afterEach, describe, expect, it, vi } from "vitest";
import { Effect, Schema } from "effect";
import { sql } from "kysely";
import { ownerDb } from "@danielfgray/stompbox/visitor";
import type { DB } from "../../generated/db.js";
import { handleApiRequest, runApiEffect } from "./apiHandler.js";
import { Sessions } from "../services/sessions.js";

const owner = ownerDb<DB>();
const IdRow = Schema.Struct({ id: Schema.String });

const runId = Math.random().toString(36).slice(2, 8);

// The calendar settings the service reads before it calls Google: a refresh token that marks the
// calendar as connected, and a cached access token, so no refresh request is made.
const calendarSettings = [
  ["gcal_refresh_token", "refresh-token"],
  ["gcal_access_token", "cached-token"],
  ["gcal_access_token_expires_at", Date.now() + 300_000],
  ["gcal_calendar_id", "primary"],
] as const;

const signedInCookie = runApiEffect(
  Effect.gen(function* () {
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
    return `session=${token}`;
  }),
);

const writeCalendarSettings = Effect.forEach(calendarSettings, ([key, value]) =>
  owner.exec((k) =>
    k
      .insertInto("app_private.admin_settings")
      .values({ key, value: JSON.stringify(value) })
      .onConflict((oc) => oc.column("key").doUpdateSet((eb) => ({ value: eb.ref("excluded.value") }))),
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

describe("GET /api/available-slots", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("answers a Google 500 as a 502 whose body holds no Google text", async () => {
    const cookie = await signedInCookie;
    await runApiEffect(writeCalendarSettings.pipe(Effect.andThen(Effect.void)));
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response("internal detail from google", { status: 500 }),
    );

    try {
      const response = await handleApiRequest(
        new Request("http://dfg.test/api/available-slots?date=2026-07-14", {
          headers: { cookie, "x-requested-with": "dfg" },
        }),
      );

      expect(response.status).toBe(502);
      const body = await response.text();
      expect(body).not.toContain("internal detail from google");
      expect(JSON.parse(body)).toEqual({
        _tag: "BadGateway",
        message: "Google Calendar request failed",
        upstreamStatus: 500,
      });
    } finally {
      await runApiEffect(clearCalendarSettings);
    }
  });
});
