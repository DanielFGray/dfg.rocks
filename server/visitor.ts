import { Effect, Option } from "effect";
import { RequestSession, Visitor } from "@danielfgray/stompbox/visitor";

/**
 * Runs `effect` as the request's visitor, in one transaction: `Visitor.run`
 * opens it on the API pool, switches the transaction to the visitor role,
 * binds the session to `my.session_id`, and provides the transaction's
 * connection, which `visitorDb` queries through. A request with no session
 * runs anonymously, and row security admits only what anyone may read.
 */
export const withAuthContext =
  (sessionId: string | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const visitor = yield* Visitor;
      return yield* visitor
        .run(effect)
        .pipe(Effect.provideService(RequestSession, Option.fromNullishOr(sessionId)));
    });
