import { sql } from "kysely";
import { Clock, Context, Effect, Layer, Option, Schema } from "effect";
import { ownerDb } from "@danielfgray/stompbox/visitor";
import { GoogleCalendar } from "../../server/services/googleCalendar.js";
import { LocationType, LessonStatus } from "../../shared/schemas.js";
import type { DB } from "../../generated/db.js";
import { actAs } from "../../server/services/lessonNotices.js";

export const CalendarSyncJob = Schema.Struct({
  lessonId: Schema.String.check(Schema.isUUID()),
  gcalEventId: Schema.NullOr(Schema.String),
});

/** This file's owner queries; row-level security does not limit the owner. */
const owner = ownerDb<DB>();

/** Reconciles the committed lesson with Google; failures remain failures for worker retry. */
export class CalendarSync extends Context.Service<CalendarSync>()("dfg-rocks/calendarSync", {
  make: Effect.gen(function* () {
    const calendar = yield* GoogleCalendar;
    return {
      poll: Effect.fn("CalendarSync.poll")(function* () {
        const poll = Effect.gen(function* () {
          if (!(yield* calendar.isConnected())) return;
          // The lesson updates and the token store are separate idempotent
          // writes, and the token is stored only after the changes it describes
          // are committed. A poll that fails anywhere leaves the old token, so the
          // next run refetches and reapplies the same changes.
          const changes = yield* calendar.syncChanges();
          const apply = Effect.forEach(
            changes.events,
            (event) =>
              Effect.gen(function* () {
                const start = event.start?.dateTime;
                if (event.status === "cancelled") {
                  yield* owner.exec((k) =>
                    k
                      .updateTable("app_public.lessons")
                      .set({
                        status: "cancelled",
                        cancelled_at: sql`now()`,
                        cancellation_reason: "Cancelled from Google Calendar",
                      })
                      .where("gcal_event_id", "=", event.id)
                      .where("status", "=", "scheduled"),
                  );
                } else if (start) {
                  yield* owner.exec((k) =>
                    k
                      .updateTable("app_public.lessons")
                      .set({ scheduled_at: new Date(start) })
                      .where("gcal_event_id", "=", event.id),
                  );
                }
              }),
            { discard: true },
          );
          // Google does not say who edited an event, but only staff can, so no staff member
          // gets the lesson-change notice.
          yield* owner.withTransaction(actAs("staff").pipe(Effect.andThen(apply)));
          yield* calendar.saveSyncToken(changes.nextSyncToken);
        });
        // One-attempt job: whatever the poll's outcome, it queues its own
        // successor. A crash that loses the successor is repaired by the
        // crontab's backstop entry for `gcal__sync`.
        yield* poll.pipe(
          Effect.catchCause((cause) => Effect.logError("Google Calendar poll failed", cause)),
        );
        const runAt = new Date((yield* Clock.currentTimeMillis) + 3 * 60_000);
        yield* owner.exec((k) =>
          k.selectNoFrom(
            sql<string>`(graphile_worker.add_job('gcal__sync', '{}'::json, run_at := ${runAt}, queue_name := 'gcal', max_attempts := 1, job_key := 'gcal__sync', job_key_mode := 'replace')).id`.as(
              "job_id",
            ),
          ),
        );
      }),

      sync: Effect.fn("CalendarSync.sync")(function* (job: typeof CalendarSyncJob.Type) {
        if (!(yield* calendar.isConnected())) {
          yield* Effect.logInfo("Calendar sync skipped: Google Calendar is not connected", {
            lessonId: job.lessonId,
          });
          return;
        }
        const lesson = Option.getOrNull(
          yield* owner.maybe(LessonRow, (k) =>
            k
              .selectFrom("app_public.lessons as l")
              .innerJoin("app_public.users as u", "u.id", "l.student_id")
              .select([
                "l.id",
                "l.status",
                "l.gcal_event_id",
                "l.scheduled_at",
                "l.duration_minutes",
                "l.location_type",
                "u.name",
                "u.username",
              ])
              .where("l.id", "=", job.lessonId),
          ),
        );
        const stableEventId = `df9${job.lessonId.replaceAll("-", "").toLowerCase()}`;
        if (!lesson || lesson.status !== "scheduled") {
          // A create can reach Google before a concurrent delete commits, without its ID reaching the row.
          const eventId = lesson?.gcal_event_id ?? job.gcalEventId ?? stableEventId;
          yield* calendar.deleteEvent(eventId);
          yield* owner.exec((k) =>
            k
              .updateTable("app_public.lessons")
              .set({ gcal_event_id: null })
              .where("id", "=", job.lessonId),
          );
          return;
        }
        const start = new Date(lesson.scheduled_at);
        const details = {
          summary: `Lesson: ${lesson.name || lesson.username}`,
          description: `${lesson.duration_minutes} min ${lesson.location_type.replaceAll("_", " ")} lesson`,
          start: start.toISOString(),
          end: new Date(start.getTime() + lesson.duration_minutes * 60000).toISOString(),
        };
        if (lesson.gcal_event_id) {
          yield* calendar.updateEvent(lesson.gcal_event_id, details);
        } else {
          const eventId = yield* calendar.createEvent({ id: stableEventId, ...details });
          yield* owner.exec((k) =>
            k
              .updateTable("app_public.lessons")
              .set({ gcal_event_id: eventId })
              .where("id", "=", job.lessonId),
          );
        }
      }),
    };
  }),
}) {
  static readonly layerNoDeps = Layer.effect(this, this.make);
  static readonly layer = this.layerNoDeps.pipe(Layer.provide(GoogleCalendar.layer));
}

// The columns of the lesson query in `sync`, the fields its callers read.
const LessonRow = Schema.Struct({
  status: LessonStatus,
  gcal_event_id: Schema.NullOr(Schema.String),
  scheduled_at: Schema.Date,
  duration_minutes: Schema.Finite,
  location_type: LocationType,
  name: Schema.NullOr(Schema.String),
  username: Schema.String,
});
