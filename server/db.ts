import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { Effect } from "effect";
import type { DatabaseError } from "@danielfgray/stompbox/db";
import { toDatabaseError } from "@danielfgray/stompbox/db";
import {
  type CompiledQuery,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
} from "kysely";
import type { DB } from "../generated/db.js";
import "./pgTypes.js";

/** Anything Kysely can compile: query builders and `sql` template expressions. */
export interface Compilable<O> {
  compile(): CompiledQuery<O>;
}

/**
 * Kysely builds and compiles queries; the Effect SQL client runs them. Running
 * through the client keeps queries inside Effect transactions, which visitor
 * queries need for their per-transaction `set_config`.
 *
 * Kysely's own `.execute()` methods are left unusable on purpose: the driver
 * rejects every connection, so a query that bypasses `execute` fails loudly
 * instead of running outside the transaction.
 */
export class Database<T = DB> extends Kysely<T> {
  constructor(private readonly client: SqlClient.SqlClient) {
    super({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new RejectingDriver(),
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    });
  }

  /** Runs a compiled query; a refusal is a stompbox `DatabaseError`. */
  execute<O extends object>(query: Compilable<O>): Effect.Effect<ReadonlyArray<O>, DatabaseError> {
    const { sql: text, parameters } = query.compile();
    return this.client.unsafe<O>(text, parameters).pipe(toDatabaseError);
  }

  withTransaction<A, E, R>(effect: Effect.Effect<A, E, R>) {
    return this.client.withTransaction(effect).pipe(toDatabaseError);
  }
}

class RejectingDriver extends DummyDriver {
  override acquireConnection(): never {
    throw new Error("Run queries with Database.execute, not Kysely's execute");
  }
}

/**
 * The one row a `returning` or a single-row select must produce. An empty
 * result is a defect: the query's own logic decides what a missing row means,
 * and a request that cannot name its row answers 500 from the boundary.
 */
export const oneRow = <O, E, R>(
  rows: Effect.Effect<ReadonlyArray<O>, E, R>,
): Effect.Effect<O, E, R> =>
  rows.pipe(
    Effect.head,
    Effect.catchTag("NoSuchElementError", (error) => Effect.die(error)),
  );

/**
 * Queues a graphile-worker job inside the current transaction. Only the job id
 * is selected: the driver decodes results in binary and has no codec for the
 * composite job row that `add_job` returns.
 */
export const addJob = (db: Database, task: string, payload: unknown) =>
  db.execute(
    db.selectNoFrom(
      sql<string>`(graphile_worker.add_job(${task}, ${JSON.stringify(payload)}::json)).id`.as(
        "job_id",
      ),
    ),
  );
