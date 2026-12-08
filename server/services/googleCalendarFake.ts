import { Context, Effect, Layer } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

/**
 * Stands in for Google Calendar in E2E runs, which start with NODE_ENV=test. It keeps one calendar
 * in memory and answers the token refresh and the events calls GoogleCalendar makes, with the
 * shapes Google returns, so no request leaves the test server. Events the app writes (a booked
 * lesson's event) stay until `reset`, so they block slots the way a real calendar does.
 *
 * A sync token names the change counter at the time it was issued; an incremental sync returns
 * every event changed after it, deleted events included as `cancelled`.
 */
export class CalendarFake extends Context.Service<CalendarFake>()(
  "dfg-rocks/googleCalendarFake/CalendarFake",
  {
    make: Effect.sync(() => {
      const events = new Map<string, StoredEvent>();
      let changeCount = 0;
      let generatedIds = 0;

      const save = (event: GcalEvent) => {
        changeCount += 1;
        events.set(event.id, { event, changedAt: changeCount });
        return event;
      };

      const respond = (
        request: HttpClientRequest.HttpClientRequest,
        url: URL,
      ): HttpClientResponse.HttpClientResponse => {
        const json = (status: number, body: unknown) =>
          HttpClientResponse.fromWeb(request, Response.json(body, { status }));

        if (request.method === "POST" && url.href === TOKEN_URL) {
          return json(200, {
            access_token: "fake-access-token",
            expires_in: 3600,
          });
        }
        const route = matchEventsPath(url.pathname);
        if (route === null) {
          return json(404, {
            error: { message: `Not faked: ${request.method} ${url.pathname}` },
          });
        }
        const stored =
          route.eventId === null ? undefined : events.get(route.eventId);

        if (route.eventId === null && request.method === "GET") {
          const syncToken = url.searchParams.get("syncToken");
          const since =
            syncToken === null
              ? null
              : Number(syncToken.replace(SYNC_PREFIX, ""));
          const timeMin = url.searchParams.get("timeMin");
          const timeMax = url.searchParams.get("timeMax");
          const items = [...events.values()]
            .filter((s) =>
              since === null
                ? s.event.status !== "cancelled"
                : s.changedAt > since,
            )
            .map((s) => s.event)
            .filter((e) => since !== null || overlaps(e, timeMin, timeMax))
            .sort((a, b) => startOf(a).localeCompare(startOf(b)));
          return json(200, {
            items,
            nextSyncToken: `${SYNC_PREFIX}${changeCount}`,
          });
        }
        if (route.eventId === null && request.method === "POST") {
          const body = bodyOf(request);
          generatedIds += 1;
          const id =
            typeof body.id === "string" ? body.id : `fakeevent${generatedIds}`;
          if (events.get(id)?.event.status === "confirmed") {
            return json(409, {
              error: { message: "The requested identifier already exists." },
            });
          }
          return json(
            200,
            save({ ...body, id, status: "confirmed" } as GcalEvent),
          );
        }
        if (stored === undefined) {
          return json(404, { error: { message: "Not Found" } });
        }
        if (request.method === "GET") return json(200, stored.event);
        if (request.method === "PATCH") {
          return json(
            200,
            save({ ...stored.event, ...bodyOf(request), id: stored.event.id }),
          );
        }
        if (request.method === "DELETE") {
          if (stored.event.status === "cancelled")
            return json(410, { error: { message: "Gone" } });
          save({ ...stored.event, status: "cancelled" });
          return HttpClientResponse.fromWeb(
            request,
            new Response(null, { status: 204 }),
          );
        }
        return json(405, {
          error: { message: `Not faked: ${request.method} ${url.pathname}` },
        });
      };

      return {
        /** The HttpClient GoogleCalendar uses in place of the network. */
        http: HttpClient.make((request, url) =>
          Effect.sync(() => respond(request, url)),
        ),
        /** Empties the calendar, so each test starts from no events. */
        reset: Effect.sync(() => {
          events.clear();
        }),
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
  /** The fake's HttpClient, from the CalendarFake in context. */
  static readonly layerHttp = Layer.effect(
    HttpClient.HttpClient,
    CalendarFake.use((fake) => Effect.succeed(fake.http)),
  );
}

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const EVENTS_PATH =
  /^\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/;
const SYNC_PREFIX = "fake-sync-";

interface GcalEvent {
  readonly id: string;
  readonly status: "confirmed" | "cancelled";
  readonly start?: { readonly dateTime?: string; readonly date?: string };
  readonly end?: { readonly dateTime?: string; readonly date?: string };
  readonly [field: string]: unknown;
}

interface StoredEvent {
  readonly event: GcalEvent;
  /** The change counter when the event last changed. */
  readonly changedAt: number;
}

function matchEventsPath(pathname: string) {
  const match = EVENTS_PATH.exec(pathname);
  if (match === null) return null;
  return {
    eventId: match[2] === undefined ? null : decodeURIComponent(match[2]),
  };
}

function bodyOf(
  request: HttpClientRequest.HttpClientRequest,
): Record<string, unknown> {
  if (request.body._tag !== "Uint8Array") return {};
  return JSON.parse(new TextDecoder().decode(request.body.body)) as Record<
    string,
    unknown
  >;
}

const startOf = (event: GcalEvent) =>
  event.start?.dateTime ?? event.start?.date ?? "";
const endOf = (event: GcalEvent) =>
  event.end?.dateTime ?? event.end?.date ?? "";

function overlaps(
  event: GcalEvent,
  timeMin: string | null,
  timeMax: string | null,
) {
  const start = Date.parse(startOf(event));
  const end = Date.parse(endOf(event));
  return (
    (timeMin === null || end > Date.parse(timeMin)) &&
    (timeMax === null || start < Date.parse(timeMax))
  );
}
