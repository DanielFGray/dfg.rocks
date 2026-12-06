import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Effect, Config } from "effect";
import { Contract } from "../../shared/httpApi.js";
import { GoogleCalendar } from "../services/googleCalendar.js";

export const CalendarConnectAdminApiGroupLive = HttpApiBuilder.group(
  Contract,
  "calendarConnectAdmin",
  (handlers) =>
    handlers
      .handle(
        "gcalConnect",
        Effect.fnUntraced(function* () {
          const rootUrl = yield* Config.String("VITE_ROOT_URL").pipe(Effect.orDie);
          const authorization = yield* GoogleCalendar.use((googleCalendarService) =>
            googleCalendarService.createAuthorizationRequest(rootUrl),
          );
          let response = HttpServerResponse.redirect(authorization.url.toString());
          response = yield* HttpServerResponse.setCookie(
            response,
            GoogleCalendar.getAuthCookieName(),
            GoogleCalendar.encodeAuthState(authorization.state),
            yield* GoogleCalendar.getAuthCookieOptions(rootUrl),
          ).pipe(Effect.orDie);
          return response;
        }),
      )
      .handle(
        "gcalCallback",
        Effect.fnUntraced(function* ({ request, query }) {
          const rootUrl = yield* Config.String("VITE_ROOT_URL").pipe(Effect.orDie);
          const authCookieName = GoogleCalendar.getAuthCookieName();
          const cookieOptions = yield* GoogleCalendar.getAuthCookieOptions(rootUrl);
          const authState = yield* GoogleCalendar.decodeAuthState(request.cookies[authCookieName]);
          // OAuth failures are raw responses so the one-time state cookie is expired on failure.
          const fail = (status: number, message: string) =>
            HttpServerResponse.expireCookie(
              HttpServerResponse.jsonUnsafe({ error: message }, { status }),
              authCookieName,
              cookieOptions,
            ).pipe(Effect.orDie);
          if (query.error) {
            return yield* fail(400, `Google Calendar OAuth failed (${query.error})`);
          }
          if (!query.code || !query.state) {
            return yield* fail(400, "Missing Google Calendar OAuth callback parameters");
          }
          const code = query.code;
          if (!authState || authState.state !== query.state) {
            return yield* fail(400, "Invalid or expired Google Calendar OAuth state");
          }
          yield* GoogleCalendar.use((googleCalendarService) =>
            googleCalendarService.handleCallback(rootUrl, code, authState.codeVerifier),
          );
          let response = HttpServerResponse.redirect(
            GoogleCalendar.getConnectRedirectUrl(rootUrl, authState.redirect),
          );
          response = yield* HttpServerResponse.expireCookie(
            response,
            authCookieName,
            cookieOptions,
          ).pipe(Effect.orDie);
          return response;
        }),
      ),
);

export const CalendarAdminApiGroupLive = HttpApiBuilder.group(
  Contract,
  "calendarAdmin",
  (handlers) =>
    handlers
      .handle(
        "gcalStatus",
        Effect.fnUntraced(function* () {
          const status = yield* GoogleCalendar.use((googleCalendarService) =>
            googleCalendarService.getGoogleCalendarStatus(),
          );
          return {
            connected: status.connected,
            calendar_id: typeof status.calendar_id === "string" ? status.calendar_id : null,
          };
        }),
      )
      .handle(
        "gcalDisconnect",
        Effect.fnUntraced(function* () {
          yield* GoogleCalendar.use((googleCalendarService) =>
            googleCalendarService.disconnectGoogleCalendar(),
          );
          return { success: true as const };
        }),
      ),
);
