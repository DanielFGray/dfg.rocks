import { Effect, Schema } from "effect";
import { sql } from "kysely";
import { ownerDb } from "@danielfgray/stompbox/visitor";
import type { DB } from "../generated/db.js";

/**
 * Queues a graphile-worker job inside the current owner transaction: a query
 * on `OwnerPool` joins the transaction `ownerDb.withTransaction` opened, so a
 * job that its caller's failure must not send is queued on the same
 * transaction and rolls back with it. Only the job id is selected: the driver
 * decodes results in binary and has no codec for the composite job row that
 * `add_job` returns.
 */
const owner = ownerDb<DB>();

export const addJob = (task: string, payload: unknown) =>
  owner.one(
    Schema.Struct({ job_id: Schema.String }),
    (k) =>
      k.selectNoFrom(
        sql<string>`(graphile_worker.add_job(${task}, ${JSON.stringify(payload)}::json)).id`.as(
          "job_id",
        ),
      ),
  );
