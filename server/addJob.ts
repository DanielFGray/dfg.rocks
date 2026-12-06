import { Effect, Schema } from "effect";
import { sql } from "kysely";
import { runnerOn } from "@danielfgray/stompbox/db";
import type { OwnerPool } from "@danielfgray/stompbox/visitor";
import type { DB } from "../generated/db.js";

/**
 * Builds the job queue for one owner pool: a query on the pool joins the
 * transaction `pool.withTransaction` opened, so a job that its caller's
 * failure must not send is queued on the same transaction and rolls back with
 * it. Each service binds it to the pool it captured at construction.
 *
 * Only the job id is selected: the driver decodes results in binary and has no
 * codec for the composite job row that `add_job` returns.
 */
export const makeAddJob = (pool: OwnerPool["Service"]) => {
  const owner = runnerOn<DB, never>(Effect.succeed(pool));
  return (task: string, payload: unknown) =>
    owner.one(
      Schema.Struct({ job_id: Schema.Finite }),
      (k) =>
        k.selectNoFrom(
          sql<number>`(graphile_worker.add_job(${task}, ${JSON.stringify(payload)}::json)).id`.as(
            "job_id",
          ),
        ),
    );
};
