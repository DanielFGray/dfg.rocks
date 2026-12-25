import * as HttpServerRequest from "effect/http/HttpServerRequest";
import { Effect, Layer, Redacted } from "effect";
import { Admin, Csrf, CurrentSession, Session, Staff } from "../../shared/api/guards.js";
import type { UserRole } from "../../shared/schemas.js";
import { Sessions } from "../services/sessions.js";
import { Forbidden, InvalidOperation, Unauthorized } from "@danielfgray/stompbox/http";

/** The server side of the contract's guards (shared/api/guards.ts). */
export const GuardsLive = Layer.mergeAll(
  Layer.effect(
    Session,
    Effect.gen(function* () {
      const sessions = yield* Sessions;
      return {
        session: (httpEffect, { credential }) =>
          sessions.validateSessionToken(Redacted.value(credential)).pipe(
            Effect.filterOrFail(
              (session) => session !== null,
              () => new Unauthorized({ message: "Unauthorized" }),
            ),
            // A database refusal is a DatabaseError, which the failure boundary answers.
            Effect.flatMap((session) => Effect.provideService(httpEffect, CurrentSession, session)),
          ),
      };
    }),
  ),
  Layer.succeed(Admin, requireRole(["admin"])),
  Layer.succeed(Staff, requireRole(["admin", "teacher"])),
  Layer.succeed(Csrf, (httpEffect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (!request.headers["x-requested-with"]) {
        return yield* new InvalidOperation({
          message: "Missing CSRF header",
          reason: "invalid_input",
          issues: [],
        });
      }
      return yield* httpEffect;
    }),
  ),
);

function requireRole(allowed: ReadonlyArray<UserRole>) {
  return <A, E, R>(httpEffect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const { user } = yield* CurrentSession;
      if (user.role === null || !allowed.includes(user.role)) {
        return yield* new Forbidden({ message: "Forbidden", reason: "access_denied" });
      }
      return yield* httpEffect;
    });
}
