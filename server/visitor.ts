import { Effect, Option } from "effect";
import { RequestSession, Visitor } from "@danielfgray/stompbox/visitor";
import type { DB } from "../generated/db.js";

/**
 * The tables the visitor role can reach: the app_public subset of a table
 * map. Row-level security and grants guard app_public; a visitor query on any
 * other table (app_private, the job queue) does not compile, so a service
 * cannot ask the visitor transaction for a table only the owner may read.
 * A helper that takes a builder from a visitor query takes this subset too,
 * so a private table does not compile inside the helper either.
 */
export type PublicTables<Tables> = Pick<
  Tables,
  Extract<keyof Tables, `app_public.${string}`>
>;

/** The app_public tables of the generated database. */
export type PublicDB = PublicTables<DB>;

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
