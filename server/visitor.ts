import { RequestSession, Visitor, VisitorTransaction } from "@danielfgray/stompbox/visitor";
import { Effect, Option } from "effect";
import { VisitorDatabase } from "./databases.js";
import { Database } from "./db.js";

/**
 * Runs `effect` as the request's visitor, in one transaction: `Visitor.run`
 * opens it on the API pool, switches the transaction to the visitor role,
 * binds the session to `my.session_id`, and provides the transaction's
 * connection. A request with no session runs anonymously, and row security
 * admits only what anyone may read.
 */
export const withAuthContext =
  (sessionId: string | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const visitor = yield* Visitor;
      return yield* visitor
        .run(
          Effect.gen(function* () {
            const transaction = yield* VisitorTransaction;
            return yield* effect.pipe(
              Effect.provideService(VisitorDatabase, new Database(transaction.sql)),
            );
          }),
        )
        .pipe(
          Effect.provideService(RequestSession, Option.fromNullishOr(sessionId)),
        );
    });
