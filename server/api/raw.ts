import * as Cookies from "effect/http/Cookies";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Config, Effect } from "effect";

const defaultCookieOptions = Effect.gen(function* () {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: (yield* Config.String("NODE_ENV")) === "production",
    path: "/",
  } satisfies NonNullable<Cookies.Cookie["options"]>;
});

export function setSessionCookie(
  response: HttpServerResponse.HttpServerResponse,
  token: string,
  expiresAt: Date,
) {
  // A missing NODE_ENV or a failed cookie write is a server fault, not a refusal.
  return Effect.flatMap(defaultCookieOptions, (options) =>
    HttpServerResponse.setCookie(response, "session", token, { ...options, expires: expiresAt }),
  ).pipe(Effect.orDie);
}

export function expireSessionCookie(response: HttpServerResponse.HttpServerResponse) {
  return Effect.flatMap(defaultCookieOptions, (options) =>
    HttpServerResponse.expireCookie(response, "session", options),
  ).pipe(Effect.orDie);
}

export function normalizeToResponse(value: unknown): HttpServerResponse.HttpServerResponse {
  if (value instanceof Response) {
    return HttpServerResponse.fromWeb(value);
  }
  if (HttpServerResponse.isHttpServerResponse(value)) {
    return value;
  }
  return value === undefined
    ? HttpServerResponse.empty({ status: 204 })
    : HttpServerResponse.jsonUnsafe(value);
}
