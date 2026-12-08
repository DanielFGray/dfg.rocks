import { expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { applicationLayer } from "../runtime.js";
import { Worker } from "../../worker/worker.js";
import { ownerDb } from "@danielfgray/stompbox/visitor";
import type { DB } from "../../generated/db.js";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { GoogleCalendar } from "../services/googleCalendar.js";

const owner = ownerDb<DB>();

// The application's services, with no job runner, as the API test bridge provides them.
const testServices = applicationLayer.pipe(
  Layer.provideMerge(Layer.succeed(Worker, { isRunning: Effect.succeed(true) })),
);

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
  k.deleteFrom("app_private.admin_settings").where(
    "key",
    "in",
    calendarSettings.map(([key]) => key),
  ),
);

// Google answering every call with a 500 whose body holds text the service must not pass on.
const failingGoogle = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response("internal detail from google", { status: 500 }),
      ),
    ),
  ),
);

it.layer(testServices)("available slots", (test) => {
  test.effect("turns a Google 500 into a BadGateway that holds no Google text", () =>
    Effect.gen(function* () {
      yield* Effect.acquireRelease(writeCalendarSettings, () =>
        clearCalendarSettings.pipe(Effect.orDie),
      );
      const calendar = yield* GoogleCalendar.pipe(
        Effect.provide(GoogleCalendar.layerWithHttp(failingGoogle)),
      );

      const error = yield* Effect.flip(
        calendar.getAvailableSlots({ date: "2026-07-14", days: 7, duration: 60 }),
      );

      expect(error).toMatchObject({
        _tag: "BadGateway",
        message: "Google Calendar request failed",
        upstreamStatus: 500,
      });
      expect(JSON.stringify(error)).not.toContain("internal detail from google");
    }).pipe(Effect.scoped),
  );
});
