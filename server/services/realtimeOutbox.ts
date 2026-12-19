import { Effect } from "effect";
import * as S from "effect/Schema";
import { sql } from "kysely";
import { ownerDb } from "@danielfgray/stompbox/visitor";
import type { DB } from "../../generated/db.js";

/**
 * Reading app_private.realtime_events by transaction, so writers take no lock.
 *
 * An event's id is taken when it is written, not when it commits, so ids do not arrive in order
 * and a reader that tracks "the last id seen" would skip an event that commits late. The reader
 * tracks a transaction watermark instead. Every transaction older than the snapshot's xmin has
 * ended, so it reads the events of the transactions in [watermark, xmin) and moves the watermark
 * to xmin: each transaction's events are read exactly once.
 *
 * The cost: an event waits until every older write transaction on the database cluster has
 * ended, in any database. A write transaction left open stalls delivery until it ends.
 *
 * A watermark is an xid8 in its text form; it outgrows a JavaScript number, so only SQL compares it.
 */
const owner = ownerDb<DB>();

const OutboxEvent = S.Struct({
  id: S.Finite,
  topic: S.String,
  event: S.String,
  subject: S.String,
});
const Window = S.Struct({ bound: S.String, waiting: S.Boolean, events: S.Array(OutboxEvent) });

/** The oldest transaction still running: the watermark to start from, skipping older events. */
export const outboxStart = owner
  .one(S.Struct({ bound: S.String }), (k) =>
    k.selectNoFrom(sql<string>`pg_snapshot_xmin(pg_current_snapshot())::text`.as("bound")),
  )
  .pipe(Effect.map((row) => row.bound));

/**
 * The events of the transactions in [watermark, bound), ordered by (tx, id), and the next
 * watermark, `bound`. `waiting` is true when committed events sit at or past the bound, held back
 * by an older open transaction: that one sends no notification if it ends without writing an
 * event, so the caller must read again on a timer. One statement, so all three come from one
 * snapshot.
 */
export const readOutbox = (watermark: string) =>
  owner.one(Window, (k) =>
    k
      .with("snapshot", (db) =>
        db.selectNoFrom(sql<string>`pg_snapshot_xmin(pg_current_snapshot())`.as("xmin")),
      )
      .selectFrom("snapshot")
      .select([
        sql<string>`snapshot.xmin::text`.as("bound"),
        sql<boolean>`exists (
          select 1 from app_private.realtime_events e where e.tx >= snapshot.xmin
        )`.as("waiting"),
        sql<ReadonlyArray<typeof OutboxEvent.Encoded>>`coalesce((
          select jsonb_agg(
            jsonb_build_object('id', e.id, 'topic', e.topic, 'event', e.event, 'subject', e.subject)
            order by e.tx, e.id
          )
          from app_private.realtime_events e
          where e.tx >= ${watermark}::xid8 and e.tx < snapshot.xmin
        ), '[]'::jsonb)`.as("events"),
      ]),
  );
