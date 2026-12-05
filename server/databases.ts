import { OwnerPool } from "@danielfgray/stompbox/visitor";
import { Context, Effect, Layer } from "effect";
import { Database } from "./db.js";

/**
 * The owner pool as a query handle. PostgreSQL does not apply the app_public
 * row-level security policies to the table owner, so this is for the
 * app_private schema (sessions, user creation) and for tooling that must
 * ignore policies.
 */
export class OwnerDatabase extends Context.Service<OwnerDatabase, Database>()(
  "dfg-rocks/databases/OwnerDatabase",
  { make: Effect.map(OwnerPool, (pool) => new Database(pool)) },
) {
  static readonly layer = Layer.effect(this, this.make);
}

/**
 * The visitor pool as a query handle for the current request. Only
 * `withAuthContext` provides it, inside `Visitor.run`, so a visitor query
 * outside a request does not compile.
 *
 * @perRequest: withAuthContext supplies this value.
 */
export class VisitorDatabase extends Context.Service<VisitorDatabase, Database>()(
  "dfg-rocks/databases/VisitorDatabase",
) {}
