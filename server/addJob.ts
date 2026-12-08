import { Effect, Schema } from "effect";
import { sql } from "kysely";
import { runnerOn } from "@danielfgray/stompbox/db";
import type { OwnerPool } from "@danielfgray/stompbox/visitor";
import type { DB } from "../generated/db.js";

/**
 * When a job runs, and which queued job it replaces. Jobs with the same `jobKey` are one job:
 * queuing it again replaces the queued payload, and `preserveRunAt` keeps the first run time,
 * so a burst of events runs the job once, a fixed time after the first.
 */
export type JobSpec = {
  readonly runAt?: Date;
  readonly jobKey?: string;
  readonly preserveRunAt?: boolean;
};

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
  return (task: string, payload: unknown, spec: JobSpec = {}) =>
    owner.one(Schema.Struct({ job_id: Schema.Finite }), (k) =>
      k.selectNoFrom(
        sql<number>`(graphile_worker.add_job(
            identifier => ${task},
            payload => ${JSON.stringify(payload)}::json,
            run_at => ${spec.runAt ?? null}::timestamptz,
            job_key => ${spec.jobKey ?? null}::text,
            job_key_mode => ${spec.preserveRunAt ? "preserve_run_at" : "replace"}::text
          )).id`.as("job_id"),
      ),
    );
};
