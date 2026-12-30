import { expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Ref, Schema } from "effect";
import pg from "pg";
import { BadGateway } from "../../shared/api/errors.js";
import { sql } from "kysely";
import type { DB } from "../../generated/db.js";
import { ownerDb } from "@danielfgray/stompbox/visitor";
import { OwnerPool } from "../pools.js";
import { databaseLayer } from "../databaseLayer.js";
import { withAuthContext } from "../visitor.js";
import { GoogleCalendar } from "../services/googleCalendar.js";
import { LessonPolicy } from "../services/lessonPolicy.js";
import { Lessons } from "../services/lessons.js";
import { CalendarSync, CalendarSyncJob } from "../../worker/calendar/calendarSync.js";
import { effectTask } from "@danielfgray/stompbox/worker";
import { jobRun, JobTestError } from "../../worker/test/jobs.js";

import * as HttpClient from "effect/http/HttpClient";

const forbidden = () => Effect.die(new Error("Google must not run in a lesson transaction"));
const forbiddenGoogle: GoogleCalendar["Service"] = {
  getGoogleCalendarStatus: forbidden,
  disconnectGoogleCalendar: forbidden,
  handleCallback: forbidden,
  isConnected: forbidden,
  disconnect: forbidden,
  listEvents: forbidden,
  createEvent: forbidden,
  deleteEvent: forbidden,
  updateEvent: forbidden,
  getAvailableSlots: forbidden,
  getWorkingHours: forbidden,
  setWorkingHours: forbidden,
  syncChanges: forbidden,
  saveSyncToken: forbidden,
  createAuthorizationRequest: forbidden,
};

/** The test's owner queries, on the pool the database layer provides. */
const owner = ownerDb<DB>();

const IdRow = Schema.Struct({ id: Schema.String });
const ScheduledAtRow = Schema.Struct({ scheduled_at: Schema.Date });
const LessonStateRow = Schema.Struct({
  id: Schema.String,
  scheduled_at: Schema.Date,
  status: Schema.String,
});

const database = databaseLayer;
const services = Layer.mergeAll(
  Lessons.layer,
  LessonPolicy.layer,
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die(new Error("Unexpected HTTP request"))),
  ),
).pipe(Layer.provideMerge(database));
const CalendarPayload = Schema.Struct({
  lessonId: Schema.String,
  gcalEventId: Schema.NullOr(Schema.String),
});

it.layer(services)("lesson calendar queue", (test) => {
  for (const method of [
    "create",
    "update",
    "delete",
    "cancel",
    "cancel-own",
    "reschedule",
    "book",
  ] as const) {
    test.effect(`${method} queues synchronization without calling Google`, () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture;
        const service = yield* Lessons;
        const mutations = {
          create: service.createLesson({
            studentId: fixture.studentId,
            scheduledAt: fixture.nextTime,
            durationMinutes: 60,
            locationType: "online",
            gcalEventId: null,
          }),
          update: service.updateLesson(fixture.lesson.id, {
            scheduledAt: fixture.nextTime,
          }),
          delete: service.deleteLesson(fixture.lesson.id),
          cancel: service
            .cancelLesson(fixture.lesson.id, { reason: null, deposit: null })
            .pipe(Effect.map((cancelled) => cancelled.lesson)),
          "cancel-own": service.cancelMyLesson({
            studentId: fixture.studentId,
            lessonId: fixture.lesson.id,
            reason: null,
          }),
          reschedule: service.rescheduleMyLesson({
            studentId: fixture.studentId,
            lessonId: fixture.lesson.id,
            scheduledAt: fixture.nextTime,
          }),
          // The fixture's rate is monthly prepaid, so the booking needs no deposit and books at once.
          book: service
            .bookLesson({
              userId: fixture.studentId,
              scheduledAt: fixture.nextTime,
              durationMinutes: 60,
              locationType: "online",
            })
            .pipe(
              Effect.flatMap((booking) =>
                booking._tag === "Booked"
                  ? Effect.succeed(booking.lesson)
                  : Effect.die("a monthly-prepaid booking needs no deposit"),
              ),
            ),
        };
        const lesson = yield* mutations[method].pipe(
          withAuthContext(fixture.sessionId),
          Effect.provideService(GoogleCalendar, forbiddenGoogle),
        );
        expect(yield* queuedJobs(lesson.id)).toEqual([
          {
            lessonId: lesson.id,
            gcalEventId:
              method === "create" || method === "book" ? null : fixture.lesson.gcal_event_id,
          },
        ]);
      }).pipe(Effect.scoped),
    );
  }

  test.effect("an insert queues its payload in the row transaction", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      const lesson = yield* owner.one(IdRow, (k) =>
        k
          .insertInto("app_public.lessons")
          .values({
            student_id: fixture.studentId,
            scheduled_at: fixture.nextTime,
            duration_minutes: 60,
            location_type: "online",
          })
          .returning("id"),
      );
      expect(yield* queuedJobs(lesson.id)).toEqual([{ lessonId: lesson.id, gcalEventId: null }]);
    }).pipe(Effect.scoped),
  );

  test.effect(
    "repeated time, cancel and delete changes replace one job and retain the old event ID",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture;
        const expected = [
          {
            lessonId: fixture.lesson.id,
            gcalEventId: fixture.lesson.gcal_event_id,
          },
        ];
        yield* owner.exec((k) =>
          k
            .updateTable("app_public.lessons")
            .set({ scheduled_at: fixture.nextTime })
            .where("id", "=", fixture.lesson.id),
        );
        expect(yield* queuedJobs(fixture.lesson.id)).toEqual(expected);
        yield* owner.exec((k) =>
          k
            .updateTable("app_public.lessons")
            .set({ status: "cancelled" })
            .where("id", "=", fixture.lesson.id),
        );
        expect(yield* queuedJobs(fixture.lesson.id)).toEqual(expected);
        yield* owner.exec((k) =>
          k.deleteFrom("app_public.lessons").where("id", "=", fixture.lesson.id),
        );
        expect(yield* queuedJobs(fixture.lesson.id)).toEqual(expected);
      }).pipe(Effect.scoped),
  );

  test.effect("changing only the calendar event ID does not queue a job", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      yield* owner.exec((k) =>
        k
          .updateTable("app_public.lessons")
          .set({ gcal_event_id: null })
          .where("id", "=", fixture.lesson.id),
      );
      expect(yield* queuedJobs(fixture.lesson.id)).toEqual([]);
    }).pipe(Effect.scoped),
  );

  for (const method of ["reschedule", "staff edit"] as const) {
    test.effect(`a ${method} waiting for the booking lock holds no lock on its lesson`, () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture;
        const service = yield* Lessons;
        // Another booker, as a staff edit does: it takes the booking lock, then writes the lesson.
        const other = yield* Effect.acquireRelease(
          Effect.promise(async () => {
            const client = new pg.Client({
              connectionString: process.env.DATABASE_URL,
            });
            await client.connect();
            return client;
          }),
          (client) => Effect.promise(() => client.end()),
        );
        yield* Effect.promise(async () => {
          await other.query("begin");
          await other.query("select app_public.booking_slot_is_free($1, 60)", [fixture.nextTime]);
        });
        const moves = {
          reschedule: service.rescheduleMyLesson({
            studentId: fixture.studentId,
            lessonId: fixture.lesson.id,
            scheduledAt: fixture.nextTime,
          }),
          "staff edit": service.updateLesson(fixture.lesson.id, {
            scheduledAt: fixture.nextTime,
          }),
        };
        const move = yield* moves[method].pipe(
          withAuthContext(fixture.sessionId),
          Effect.flip,
          Effect.forkChild,
        );
        yield* Effect.promise(async () => {
          await waitUntilItBlocksAnother(other);
          await other.query("set local lock_timeout = '500ms'");
          await other.query("update app_public.lessons set duration_minutes = 90 where id = $1", [
            fixture.lesson.id,
          ]);
          await other.query("commit");
        });
        // The slot was checked for 60 minutes, so the 90-minute lesson must not move.
        expect(yield* Fiber.join(move)).toMatchObject({
          reason: "related_data",
        });
      }).pipe(Effect.scoped),
    );
  }

  test.effect("a caller rollback removes the calendar job and the lesson change", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      const service = yield* Lessons;
      const failure = yield* service
        .updateLesson(fixture.lesson.id, { scheduledAt: fixture.nextTime })
        .pipe(
          Effect.andThen(Effect.fail("rollback")),
          withAuthContext(fixture.sessionId),
          Effect.flip,
        );
      expect(failure).toBe("rollback");
      expect(yield* queuedJobs(fixture.lesson.id)).toEqual([]);
      const row = yield* owner.one(ScheduledAtRow, (k) =>
        k
          .selectFrom("app_public.lessons")
          .select("scheduled_at")
          .where("id", "=", fixture.lesson.id),
      );
      expect(row.scheduled_at.getTime()).toBe(fixture.nextTime.getTime() - 86400000);
    }).pipe(Effect.scoped),
  );

  for (const scenario of ["create", "update", "cancel", "missing", "disconnected"] as const) {
    test.effect(`worker reconciles ${scenario}`, () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture;
        const recorded = yield* recordingCalendar;
        if (scenario === "create")
          yield* owner.exec((k) =>
            k
              .updateTable("app_public.lessons")
              .set({ gcal_event_id: null })
              .where("id", "=", fixture.lesson.id),
          );
        if (scenario === "cancel")
          yield* owner.exec((k) =>
            k
              .updateTable("app_public.lessons")
              .set({ status: "cancelled" })
              .where("id", "=", fixture.lesson.id),
          );
        if (scenario === "missing")
          yield* owner.exec((k) =>
            k.deleteFrom("app_public.lessons").where("id", "=", fixture.lesson.id),
          );
        yield* removeJob(fixture.lesson.id);
        const calendar =
          scenario === "disconnected"
            ? { ...forbiddenGoogle, isConnected: () => Effect.succeed(false) }
            : recorded.calendar;
        yield* runCalendarJob({
          lessonId: fixture.lesson.id,
          gcalEventId: fixture.lesson.gcal_event_id,
        }).pipe(Effect.provideService(GoogleCalendar, calendar));
        const details = {
          summary: "Lesson: Calendar Student",
          description: "60 min online lesson",
          start: new Date(fixture.nextTime.getTime() - 86400000).toISOString(),
          end: new Date(fixture.nextTime.getTime() - 86400000 + 3600000).toISOString(),
        };
        expect(yield* recorded.calls).toEqual(
          scenario === "disconnected"
            ? []
            : scenario === "create"
              ? [
                  {
                    method: "create",
                    event: {
                      id: "df9123e4567e89b12d3a456426614174000",
                      ...details,
                    },
                  },
                ]
              : scenario === "update"
                ? [
                    {
                      method: "update",
                      id: fixture.lesson.gcal_event_id,
                      event: details,
                    },
                  ]
                : [{ method: "delete", id: fixture.lesson.gcal_event_id }],
        );
        const row = yield* owner.all(
          Schema.Struct({ gcal_event_id: Schema.NullOr(Schema.String) }),
          (k) =>
            k
              .selectFrom("app_public.lessons")
              .select("gcal_event_id")
              .where("id", "=", fixture.lesson.id),
        );
        expect(row).toEqual(
          scenario === "missing"
            ? []
            : [
                {
                  gcal_event_id:
                    scenario === "create"
                      ? "df9123e4567e89b12d3a456426614174000"
                      : scenario === "cancel"
                        ? null
                        : fixture.lesson.gcal_event_id,
                },
              ],
        );
        expect(yield* queuedJobs(fixture.lesson.id)).toEqual([]);
      }).pipe(Effect.scoped),
    );
  }

  test.effect("worker failures stay failed for retry", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      const error = new BadGateway({ message: "Google unavailable" });
      const calendar = {
        ...forbiddenGoogle,
        isConnected: () => Effect.succeed(true),
        updateEvent: () => Effect.fail(error),
      };
      const failure = yield* runCalendarJob({
        lessonId: fixture.lesson.id,
        gcalEventId: null,
      }).pipe(Effect.provideService(GoogleCalendar, calendar), Effect.flip);
      expect(failure.cause).toEqual(error);
    }).pipe(Effect.scoped),
  );

  test.effect("the poll applies Google's changes and then stores the token", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      const second = yield* owner.one(
        Schema.Struct({
          id: Schema.String,
          gcal_event_id: Schema.NullOr(Schema.String),
        }),
        (k) =>
          k
            .insertInto("app_public.lessons")
            .values({
              student_id: fixture.studentId,
              scheduled_at: fixture.nextTime,
              duration_minutes: 60,
              location_type: "online",
              gcal_event_id: "evt-second",
            })
            .returning(["id", "gcal_event_id"]),
      );
      const saved = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* runPoll(
        {
          events: [
            {
              id: fixture.lesson.gcal_event_id!,
              start: { dateTime: fixture.nextTime.toISOString() },
            },
            { id: second.gcal_event_id!, status: "cancelled" },
          ],
          nextSyncToken: "t-new",
        },
        saved,
        fixture.pool,
      );
      const rows = new Map(
        (yield* owner.all(LessonStateRow, (k) =>
          k
            .selectFrom("app_public.lessons")
            .select(["id", "scheduled_at", "status"])
            .where("student_id", "=", fixture.studentId),
        )).map((row) => [row.id, row]),
      );
      expect(rows.get(fixture.lesson.id)).toMatchObject({
        scheduled_at: fixture.nextTime,
        status: "scheduled",
      });
      expect(rows.get(second.id)).toMatchObject({ status: "cancelled" });
      // Google does not say who edited, so the lesson-change notice leaves all staff out.
      const notices = yield* owner.all(
        Schema.Struct({ actor: Schema.NullOr(Schema.String) }),
        (k) =>
          k
            .selectFrom(
              sql<{
                actor: string | null;
              }>`(select j.payload ->> 'actor' as actor from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id = j.task_id where t.identifier = 'lessons__notify_change' and j.payload ->> 'student_id' = ${fixture.studentId} and j.payload ->> 'change' = 'cancelled')`.as(
                "notices",
              ),
            )
            .select("actor"),
      );
      expect(notices).toEqual([{ actor: "staff" }]);
      expect(yield* Ref.get(saved)).toEqual(["t-new"]);
      expect(yield* pollSuccessors()).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  test.effect("a poll whose lesson updates fail stores no token and still requeues", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      const saved = yield* Ref.make<ReadonlyArray<string>>([]);
      yield* runPoll(
        {
          events: [
            {
              id: fixture.lesson.gcal_event_id!,
              start: { dateTime: fixture.nextTime.toISOString() },
            },
          ],
          nextSyncToken: "t-new",
        },
        saved,
        failingLessonUpdates(fixture.pool),
      );
      expect(yield* Ref.get(saved)).toEqual([]);
      const row = yield* owner.one(ScheduledAtRow, (k) =>
        k
          .selectFrom("app_public.lessons")
          .select("scheduled_at")
          .where("id", "=", fixture.lesson.id),
      );
      expect(row.scheduled_at.getTime()).toBe(fixture.nextTime.getTime() - 86400000);
      expect(yield* pollSuccessors()).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  test.effect(
    "a missing row without a stored event ID still removes a partially created event",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture;
        const recorded = yield* recordingCalendar;
        yield* owner.exec((k) =>
          k.deleteFrom("app_public.lessons").where("id", "=", fixture.lesson.id),
        );
        yield* runCalendarJob({
          lessonId: fixture.lesson.id,
          gcalEventId: null,
        }).pipe(Effect.provideService(GoogleCalendar, recorded.calendar));
        expect(yield* recorded.calls).toEqual([
          { method: "delete", id: "df9123e4567e89b12d3a456426614174000" },
        ]);
      }).pipe(Effect.scoped),
  );

  test.effect("a malformed lesson UUID fails before calling Google", () =>
    runCalendarJob({ lessonId: "not-a-uuid", gcalEventId: null }).pipe(
      Effect.provideService(GoogleCalendar, forbiddenGoogle),
      Effect.flip,
      Effect.tap((error) =>
        Effect.sync(() => expect(error.cause).toMatchObject({ _tag: "SchemaError" })),
      ),
    ),
  );
});

type CalendarCall =
  | {
      method: "create";
      event: Parameters<GoogleCalendar["Service"]["createEvent"]>[0];
    }
  | {
      method: "update";
      id: string;
      event: Parameters<GoogleCalendar["Service"]["updateEvent"]>[1];
    }
  | { method: "delete"; id: string };

const recordingCalendar = Effect.gen(function* () {
  const calls = yield* Ref.make<ReadonlyArray<CalendarCall>>([]);
  const calendar: GoogleCalendar["Service"] = {
    ...forbiddenGoogle,
    isConnected: () => Effect.succeed(true),
    createEvent: (event) =>
      Ref.update(calls, (all) => [...all, { method: "create", event } satisfies CalendarCall]).pipe(
        Effect.as(event.id),
      ),
    updateEvent: (id, event) =>
      Ref.update(calls, (all) => [...all, { method: "update", id, event } satisfies CalendarCall]),
    deleteEvent: (id) =>
      Ref.update(calls, (all) => [...all, { method: "delete", id } satisfies CalendarCall]),
  };
  return { calendar, calls: Ref.get(calls) };
});

/** Resolves once another backend waits on a lock this connection's transaction holds. */
async function waitUntilItBlocksAnother(client: pg.Client): Promise<void> {
  for (let attempt = 0; attempt < 10_000; attempt++) {
    const blocked = await client.query(
      "select 1 from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))",
    );
    if (blocked.rows.length > 0) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error("no backend waited on this connection");
}

const queuedJobs = Effect.fnUntraced(function* (lessonId: string) {
  const rows = yield* owner.all(Schema.Struct({ payload: Schema.String }), (k) =>
    k
      .selectFrom(
        sql<{
          key: string;
          task_identifier: string;
          payload: string;
        }>`(select j.key, t.identifier as task_identifier, j.payload::text as payload from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id = j.task_id)`.as(
          "jobs",
        ),
      )
      .select("payload")
      .where("key", "=", `lessons__sync_calendar_event:${lessonId}`)
      .where("task_identifier", "=", "lessons__sync_calendar_event"),
  );
  return yield* Effect.forEach(rows, (row) =>
    Schema.decodeEffect(Schema.fromJsonString(CalendarPayload))(row.payload),
  );
});

const createUser = (role: "admin" | "student") =>
  Effect.acquireRelease(
    owner.one(Schema.Struct({ id: Schema.String }), (k) =>
      k
        .insertInto("app_public.users")
        .values({
          username: sql<string>`'calendar_' || ${role} || '_' || gen_random_uuid()::text`,
          name: "Calendar Student",
          role,
        })
        .returning("id"),
    ),
    (user) =>
      owner
        .exec((k) => k.deleteFrom("app_public.users").where("id", "=", user.id))
        .pipe(Effect.orDie),
  );

const removeJob = (lessonId: string) =>
  owner.exec((k) =>
    k.selectNoFrom(
      sql<string>`(graphile_worker.remove_job(${`lessons__sync_calendar_event:${lessonId}`})).id::text`.as(
        "id",
      ),
    ),
  );

const makeFixture = Effect.gen(function* () {
  const pool = yield* OwnerPool;
  const admin = yield* createUser("admin");
  const student = yield* createUser("student");
  const session = yield* owner.one(Schema.Struct({ id: Schema.String }), (k) =>
    k.insertInto("app_private.sessions").values({ user_id: admin.id }).returning("id"),
  );
  yield* owner.exec((k) =>
    k.insertInto("app_public.student_rates").values({
      student_id: student.id,
      rate_cents: 5000,
      lesson_duration_minutes: 60,
      location_type: "online",
      billing_model: "monthly_prepaid",
    }),
  );
  const time = new Date(Date.now() + 365 * 86400000);
  const lesson = yield* owner.one(
    Schema.Struct({
      id: Schema.String,
      gcal_event_id: Schema.NullOr(Schema.String),
    }),
    (k) =>
      k
        .insertInto("app_public.lessons")
        .values({
          id: "123e4567-e89b-12d3-a456-426614174000",
          student_id: student.id,
          scheduled_at: time,
          duration_minutes: 60,
          location_type: "online",
          gcal_event_id: sql<string>`'calendar_event_' || gen_random_uuid()::text`,
        })
        .returning(["id", "gcal_event_id"]),
  );
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const lessons = yield* owner.all(Schema.Struct({ id: Schema.String }), (k) =>
        k.selectFrom("app_public.lessons").select("id").where("student_id", "=", student.id),
      );
      yield* owner.exec((k) =>
        k.deleteFrom("app_public.lessons").where("student_id", "=", student.id),
      );
      for (const id of new Set([lesson.id, ...lessons.map((row) => row.id)])) yield* removeJob(id);
    }).pipe(Effect.orDie),
  );
  yield* removeJob(lesson.id);
  return {
    pool,
    adminId: admin.id,
    studentId: student.id,
    sessionId: session.id,
    lesson,
    nextTime: new Date(time.getTime() + 86400000),
  };
});

/** Invokes the registered job with the calendar dependency supplied by each scenario. */
const runCalendarJob = (input: unknown) =>
  Effect.gen(function* () {
    const calendar = yield* CalendarSync;
    const context = yield* Effect.context<OwnerPool>();
    yield* Effect.tryPromise({
      try: () =>
        effectTask(context)(CalendarSyncJob, calendar.sync)(
          input,
          jobRun("lessons__sync_calendar_event"),
        ),
      catch: (cause) => new JobTestError({ cause }),
    });
  }).pipe(Effect.provide(CalendarSync.layerNoDeps));

/** Builds the poll with a stub calendar and a database the test controls. */
const runPoll = (
  changes: {
    events: ReadonlyArray<{
      id: string;
      status?: string;
      start?: { dateTime?: string };
    }>;
    nextSyncToken: string;
  },
  saved: Ref.Ref<ReadonlyArray<string>>,
  pool: OwnerPool["Service"],
) =>
  CalendarSync.make.pipe(
    Effect.flatMap((calendarSync) => calendarSync.poll()),
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(GoogleCalendar, {
          ...forbiddenGoogle,
          isConnected: () => Effect.succeed(true),
          syncChanges: () => Effect.succeed(changes),
          saveSyncToken: (token: string) => Ref.update(saved, (all) => [...all, token]),
        } as unknown as GoogleCalendar["Service"]),
        Layer.succeed(OwnerPool, pool),
      ),
    ),
  );

/** The queued `gcal__sync` successor jobs. */
const pollSuccessors = Effect.fnUntraced(function* () {
  return yield* owner.all(Schema.Struct({ run_at: Schema.Date }), (k) =>
    k
      .selectFrom(
        sql<{
          run_at: Date;
        }>`(select j.run_at from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id = j.task_id where t.identifier = 'gcal__sync')`.as(
          "successors",
        ),
      )
      .select("run_at"),
  );
});

/**
 * A pool whose lesson writes fail, so the poll's Google changes cannot apply.
 * The runner's statements go through the pool's `unsafe`, so intercepting it
 * fails exactly the statements the old query-double intercepted.
 */
const failingLessonUpdates = (pool: OwnerPool["Service"]): OwnerPool["Service"] => {
  const failing = Object.create(pool) as {
    -readonly [K in keyof OwnerPool["Service"]]: OwnerPool["Service"][K];
  };
  failing.unsafe = ((sql: string, params?: ReadonlyArray<unknown>) =>
    sql.startsWith('update "app_public"."lessons"')
      ? Effect.die(new Error("lesson update failed"))
      : pool.unsafe(sql, params)) as OwnerPool["Service"]["unsafe"];
  return failing as OwnerPool["Service"];
};
