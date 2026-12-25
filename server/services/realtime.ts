import {
  Config,
  Context,
  Deferred,
  Effect,
  Layer,
  Option,
  PubSub,
  Queue,
  Redacted,
  Schedule,
  Stream,
} from "effect";
import { ConnectionError, SqlError } from "effect/sql/SqlError";
import { sql } from "kysely";
import * as S from "effect/Schema";
import pg from "pg";
import { OwnerPool } from "../pools.js";
import { outboxStart, readOutbox } from "./realtimeOutbox.js";
import { runnerOn } from "@danielfgray/stompbox/db";
import type { DB } from "../../generated/db.js";
type QueryKey = readonly string[];

/** A change one signed-in user should see: the client refetches `queryKeys`. */
type RealtimeMessage = {
  readonly userId: string;
  readonly event: string;
  readonly subject: string;
  readonly queryKeys: readonly QueryKey[];
};

const CHANNEL_QUERY_KEYS: Record<string, QueryKey[]> = {
  "rt:messages": [["messages"], ["dashboard"]],
  "rt:lessons": [
    ["my-lessons"],
    ["my-lessons", "scheduled"],
    ["available-slots"],
    ["admin-lessons"],
    ["admin", "lessons"],
    ["dashboard"],
  ],
  "rt:courses": [["courses"], ["admin", "courses"], ["admin", "students"], ["dashboard"]],
  "rt:modules": [["courses"], ["admin", "courses"]],
  "rt:materials": [
    ["library"],
    ["courses"],
    ["assignments"],
    ["admin", "courses"],
    ["admin", "students"],
  ],
  "rt:student_materials": [["assignments"], ["courses"], ["admin", "students"], ["dashboard"]],
  "rt:module_materials": [["courses"], ["assignments"], ["library"], ["admin", "courses"]],
  "rt:enrollments": [
    ["courses"],
    ["assignments"],
    ["admin", "students"],
    ["admin", "courses"],
    ["dashboard"],
  ],
  "rt:family_memberships": [
    ["auth", "user"],
    ["messages"],
    ["assignments"],
    ["courses"],
    ["my-lessons"],
    ["dashboard"],
    ["admin", "people"],
  ],
  "rt:lesson_notes": [
    ["my-lessons"],
    ["my-lesson-notes"],
    ["admin-lessons"],
    ["admin", "lessons"],
    ["dashboard"],
  ],
  "rt:practice_logs": [["practice-logs"]],
  "rt:assignment_notes": [["assignment-note"], ["assignments"]],
  "rt:lesson_deposits": [["my-lessons"], ["admin-lessons"], ["admin", "lessons"]],
  "rt:assignment_progress": [["assignments"]],
  "rt:assignment_reviews": [["assignments"]],
};

function dedupe(values: Iterable<string>): string[] {
  return [...new Set([...values].filter((value) => value.length > 0))];
}


export class Realtime extends Context.Service<Realtime>()("dfg-rocks/realtime", {
  make: Effect.gen(function* () {
    // The pool is bound here, so the service's methods stay free of
    // OwnerPool in their context: handlers call them where no pool is provided.
    const pool = yield* OwnerPool;
    const owner = runnerOn<DB, never>(Effect.succeed(pool));
    const databaseUrl = yield* Config.Redacted("DATABASE_URL");
    const hub = yield* PubSub.unbounded<RealtimeMessage>();

    let staffCache: { ids: string[]; expiresAt: number } | null = null;

    const getStaffIds = Effect.fnUntraced(function* () {
      const now = Date.now();
      if (staffCache && staffCache.expiresAt > now) {
        return staffCache.ids;
      }

      const rows = yield* owner.all(
        StaffIdColumns,
        (k) =>
          k
            .selectFrom("app_public.users")
            .select("id")
            .where((eb) => eb.or([eb("role", "=", "admin"), eb("role", "=", "teacher")])),
      );

      const ids = rows.map((row) => row.id);
      staffCache = { ids, expiresAt: now + 30_000 };
      return ids;
    });

    const expandUserIds = Effect.fnUntraced(function* (
      baseUserIds: readonly string[],
      options: { includeStaff?: boolean } = {},
    ) {
      const userIds = dedupe(baseUserIds);
      const familyIds =
        userIds.length === 0
          ? []
          : (yield* owner.all(
              UserIdColumns,
              (k) =>
                k
                  .selectFrom("app_public.family_memberships as fm_source")
                  .innerJoin(
                    "app_public.family_memberships as fm_related",
                    "fm_related.family_id",
                    "fm_source.family_id",
                  )
                  .select("fm_related.user_id")
                  .where("fm_source.user_id", "in", userIds),
              )
            ).map((row) => row.user_id);

      const staffIds = options.includeStaff ? yield* getStaffIds() : [];
      return dedupe([...userIds, ...familyIds, ...staffIds]);
    });

    const studentScopedUserIds = (studentId: string) =>
      expandUserIds([studentId], { includeStaff: true });

    const usersForCourse = Effect.fnUntraced(function* (courseId: string) {
      const rows = yield* owner.all(
        StudentIdColumns,
        (k) =>
          k
            .selectFrom("app_public.enrollments")
            .select("student_id")
            .where("course_id", "=", courseId),
      );

      return yield* expandUserIds(
        rows.map((row) => row.student_id),
        { includeStaff: true },
      );
    });

    const usersForModule = Effect.fnUntraced(function* (moduleId: string) {
      const rows = yield* owner.all(
        StudentIdColumns,
        (k) =>
          k
            .selectFrom("app_public.module_materials as mm")
            .innerJoin("app_public.modules as m", "m.id", "mm.module_id")
            .innerJoin("app_public.enrollments as e", "e.course_id", "m.course_id")
            .select("e.student_id")
            .where("mm.module_id", "=", moduleId),
      );

      return yield* expandUserIds(
        rows.map((row) => row.student_id),
        { includeStaff: true },
      );
    });

    const usersForMaterial = Effect.fnUntraced(function* (materialId: string) {
      const rows = yield* owner.all(
        StudentIdColumns,
        (k) =>
          k
            .selectFrom("app_public.student_materials")
            .select("student_id")
            .where("material_id", "=", materialId)
            .union(
              k
                .selectFrom("app_public.module_materials as mm")
                .innerJoin("app_public.modules as m", "m.id", "mm.module_id")
                .innerJoin("app_public.enrollments as e", "e.course_id", "m.course_id")
                .select("e.student_id")
                .where("mm.material_id", "=", materialId),
            ),
      );

      return yield* expandUserIds(
        rows.map((row) => row.student_id),
        { includeStaff: true },
      );
    });

    const usersForLesson = Effect.fnUntraced(function* (lessonId: string) {
      const row = yield* owner.maybe(
        StudentIdColumns,
        (k) =>
          k
            .selectFrom("app_public.lessons")
            .select("student_id")
            .where("id", "=", lessonId),
      );
      return yield* Option.match(row, {
        onNone: getStaffIds,
        onSome: (value) => studentScopedUserIds(value.student_id),
      });
    });

    const resolveUserIds = Effect.fnUntraced(function* (channel: string, subject: string) {
      switch (channel) {
        case "rt:messages":
        case "rt:family_memberships":
        case "rt:student_materials":
        case "rt:enrollments":
        case "rt:practice_logs":
        case "rt:assignment_notes":
        case "rt:lessons":
        case "rt:assignment_progress":
        case "rt:assignment_reviews":
          return yield* studentScopedUserIds(subject);
        case "rt:courses":
        case "rt:modules":
          return yield* usersForCourse(subject);
        case "rt:module_materials":
          return yield* usersForModule(subject);
        case "rt:materials":
          return yield* usersForMaterial(subject);
        case "rt:lesson_notes":
        case "rt:lesson_deposits":
          return yield* usersForLesson(subject);
        default:
          return [];
      }
    });

    const processEvent = Effect.fnUntraced(function* (row: {
      readonly topic: string;
      readonly event: string;
      readonly subject: string;
    }) {
      const queryKeys = CHANNEL_QUERY_KEYS[row.topic];
      if (!queryKeys) {
        return;
      }

      const userIds = yield* resolveUserIds(row.topic, row.subject);
      if (userIds.length === 0) {
        return;
      }

      yield* PubSub.publishAll(
        hub,
        userIds.map((userId) => ({
          userId,
          event: row.event,
          subject: row.subject,
          queryKeys,
        })),
      );
    });

    // Events written before this process started were delivered by whoever listened then.
    let watermark = yield* outboxStart.pipe(Effect.provideService(OwnerPool, pool));
    let waiting = false;
    let watermarkMovedAt = Date.now();
    let stallReported = false;

    const drainOutbox = Effect.gen(function* () {
      const window = yield* readOutbox(watermark).pipe(Effect.provideService(OwnerPool, pool));
      for (const row of window.events) {
        yield* processEvent(row);
      }
      if (window.bound !== watermark) {
        watermark = window.bound;
        watermarkMovedAt = Date.now();
        stallReported = false;
      }
      waiting = window.waiting;
      if (waiting && !stallReported && Date.now() - watermarkMovedAt > STALL_WARNING_MS) {
        stallReported = true;
        yield* Effect.logWarning(
          "Realtime events are held back by a write transaction that has stayed open",
          { watermark, heldForMs: Date.now() - watermarkMovedAt },
        );
      }
    });

    // One connection's lifetime: LISTEN, read rows that arrived while nothing
    // listened, then read again on each notification until the connection is lost.
    // While committed events wait behind an older open transaction, a timer reads
    // again: that transaction may end without writing an event, and so without a
    // notification.
    const listen = Effect.scoped(
      Effect.gen(function* () {
        const lost = yield* Deferred.make<never, SqlError>();
        const client = yield* connectListenClient(databaseUrl, lost);
        const notifications = yield* Queue.unbounded<void>();
        client.on("notification", () => {
          Queue.offerUnsafe(notifications, undefined);
        });
        yield* Effect.tryPromise({
          try: () => client.query("LISTEN realtime_events"),
          catch: toSqlError("LISTEN realtime_events failed"),
        });
        yield* Effect.forkScoped(
          Effect.sync(() => {
            if (waiting) Queue.offerUnsafe(notifications, undefined);
          }).pipe(Effect.repeat(Schedule.spaced(WAITING_RETRY))),
        );
        yield* drainOutbox;
        yield* Effect.raceFirst(
          Stream.fromQueue(notifications).pipe(
            Stream.mapEffect(() => drainOutbox),
            Stream.runDrain,
          ),
          Deferred.await(lost),
        );
      }),
    );

    yield* Effect.forkScoped(
      listen.pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Realtime listener lost its connection", error),
        ),
        Effect.retry(Schedule.spaced("5 seconds").pipe(Schedule.jittered)),
      ),
    );

    yield* Effect.forkScoped(
      owner
        .exec((k) =>
          k
            .deleteFrom("app_private.realtime_events")
            .where("created_at", "<", sql<Date>`now() - interval '24 hours'`),
        )
        .pipe(
          Effect.catch((error) => Effect.logWarning("Realtime cleanup failed", error)),
          Effect.repeat(Schedule.spaced("1 hour")),
        ),
    );

    return {
      /** Every message published after the stream starts, for every user. */
      messages: Stream.fromPubSub(hub),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

const toSqlError = (message: string) => (cause: unknown) =>
  new SqlError({ reason: new ConnectionError({ cause, message }) });

const StaffIdColumns = S.Struct({ id: S.String });
const UserIdColumns = S.Struct({ user_id: S.String });
const StudentIdColumns = S.Struct({ student_id: S.String });

/** How often to read again while committed events wait behind an older open transaction. */
const WAITING_RETRY = "250 millis";
/** How long the watermark may stay still, with events waiting, before a warning is logged. */
const STALL_WARNING_MS = 30_000;

/**
 * A dedicated LISTEN connection outside the pool. pg reports a dropped
 * connection as an 'error' event, which crashes the process when nothing
 * handles it, so the handler is attached before connect and fails `lost`.
 */
const connectListenClient = (url: Redacted.Redacted, lost: Deferred.Deferred<never, SqlError>) =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        const client = new pg.Client({ connectionString: Redacted.value(url) });
        client.on("error", (cause) => {
          Deferred.doneUnsafe(
            lost,
            Effect.fail(toSqlError("Realtime listen connection lost")(cause)),
          );
        });
        await client.connect();
        return client;
      },
      catch: toSqlError("Realtime listen connection failed"),
    }),
    (client) => Effect.promise(() => client.end().catch(() => undefined)),
  );
