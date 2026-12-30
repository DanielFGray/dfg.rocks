import {
  Cause,
  Config,
  Context,
  Deferred,
  Effect,
  Layer,
  Metric,
  Option,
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

/** One open event stream: whose changes it shows, and those it has not sent yet. */
type Subscriber = {
  readonly userIds: ReadonlyArray<string>;
  /** Topics that changed since the last message: at most one of each, however slow the client. */
  readonly pending: Set<string>;
  /** Holds one signal while `pending` has something to send; ends when the streams end. */
  readonly wake: Queue.Queue<void, Cause.Done>;
};

const subscriberCount = Metric.gauge("realtime_subscribers", {
  description: "Open event streams",
});
const pendingInvalidations = Metric.gauge("realtime_pending_invalidations", {
  description: "Changed topics waiting to be sent, over all event streams",
});
const coalescedInvalidations = Metric.counter("realtime_invalidations_coalesced_total", {
  description: "Changes merged into one already waiting on the same stream, so not sent again",
  incremental: true,
});
const outboxEvents = Metric.gauge("realtime_outbox_read_events", {
  description: "Events the last read of the outbox found waiting",
});

const CHANNEL_QUERY_KEYS: Record<string, QueryKey[]> = {
  "rt:messages": [["messages"], ["dashboard"]],
  "rt:lessons": [["my-lessons"], ["available-slots"], ["admin-lessons"], ["dashboard"]],
  "rt:courses": [["courses"], ["admin", "courses"], ["dashboard"]],
  "rt:modules": [["courses"], ["admin", "courses"]],
  "rt:materials": [["library"], ["courses"], ["assignments"], ["admin", "courses"]],
  "rt:student_materials": [["assignments"], ["courses"], ["dashboard"]],
  "rt:module_materials": [["courses"], ["assignments"], ["library"], ["admin", "courses"]],
  "rt:enrollments": [["courses"], ["assignments"], ["admin", "courses"], ["dashboard"]],
  "rt:family_memberships": [
    ["auth", "user"],
    ["messages"],
    ["assignments"],
    ["courses"],
    ["my-lessons"],
    ["dashboard"],
    ["admin", "people"],
  ],
  "rt:lesson_notes": [["my-lessons"], ["admin-lessons"], ["dashboard"]],
  "rt:practice_logs": [["practice-logs"]],
  "rt:assignment_notes": [["assignment-note"], ["assignments"]],
  "rt:lesson_deposits": [["my-lessons"], ["admin-lessons"]],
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
    const subscribers = new Set<Subscriber>();
    let closed = false;

    const publish = Effect.fnUntraced(function* (topic: string, userIds: ReadonlyArray<string>) {
      let added = 0;
      let coalesced = 0;
      for (const subscriber of subscribers) {
        if (!subscriber.userIds.some((id) => userIds.includes(id))) continue;
        if (subscriber.pending.has(topic)) {
          coalesced++;
        } else {
          subscriber.pending.add(topic);
          added++;
          Queue.offerUnsafe(subscriber.wake, undefined);
        }
      }
      yield* Metric.modify(pendingInvalidations, added);
      yield* Metric.update(coalescedInvalidations, coalesced);
    });

    /** Takes what the subscriber has not sent yet, as the query keys the client refetches. */
    const takePending = Effect.fnUntraced(function* (subscriber: Subscriber) {
      const topics = [...subscriber.pending];
      subscriber.pending.clear();
      yield* Metric.modify(pendingInvalidations, -topics.length);
      return uniqueKeys(topics.flatMap((topic) => CHANNEL_QUERY_KEYS[topic] ?? []));
    });

    const subscribe = Effect.fnUntraced(function* (userIds: ReadonlyArray<string>) {
      const subscriber = yield* Effect.acquireRelease(
        Effect.gen(function* () {
          const wake = yield* Queue.sliding<void, Cause.Done>(1);
          const subscriber: Subscriber = { userIds, pending: new Set(), wake };
          if (closed) Queue.endUnsafe(wake);
          subscribers.add(subscriber);
          yield* Metric.modify(subscriberCount, 1);
          return subscriber;
        }),
        Effect.fnUntraced(function* (subscriber) {
          subscribers.delete(subscriber);
          yield* Metric.modify(subscriberCount, -1);
          yield* Metric.modify(pendingInvalidations, -subscriber.pending.size);
        }),
      );
      return Stream.fromQueue(subscriber.wake).pipe(
        Stream.mapEffect(() => takePending(subscriber)),
        // A signal can arrive after the send that already took its topic.
        Stream.filter((queryKeys) => queryKeys.length > 0),
      );
    });

    const close = Effect.sync(() => {
      closed = true;
      for (const subscriber of subscribers) Queue.endUnsafe(subscriber.wake);
    });
    // Also when a later build replaces this one (development), so its streams reconnect to it.
    yield* Effect.addFinalizer(() => close);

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
            .selectFrom("app_public.modules as m")
            .innerJoin("app_public.enrollments as e", "e.course_id", "m.course_id")
            .select("e.student_id")
            .where("m.id", "=", moduleId),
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

    // Events written before this process started were delivered by whoever listened then.
    let watermark = yield* outboxStart.pipe(Effect.provideService(OwnerPool, pool));
    let waiting = false;
    let watermarkMovedAt = Date.now();
    let stallReported = false;

    const drainOutbox = Effect.gen(function* () {
      const window = yield* readOutbox(watermark).pipe(Effect.provideService(OwnerPool, pool));
      yield* Metric.update(outboxEvents, window.events.length);
      // Rows that name the same topic and subject reach the same users, so one lookup serves them.
      const changes = new Map(window.events.map((row) => [`${row.topic} ${row.subject}`, row]));
      yield* Metric.update(coalescedInvalidations, window.events.length - changes.size);
      for (const { topic, subject } of changes.values()) {
        yield* publish(topic, yield* resolveUserIds(topic, subject));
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
        // One signal is enough however many arrive during a read: the next read takes every event.
        const notifications = yield* Queue.sliding<void>(1);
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
      /**
       * Subscribes within the scope to changes these users see. The stream gives the query keys to
       * refetch; changes that arrive faster than it is read are merged.
       */
      subscribe,
      /** Ends every stream, and each later one at once. */
      close,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

const uniqueKeys = (keys: ReadonlyArray<QueryKey>) => [
  ...new Map(keys.map((key) => [JSON.stringify(key), key])).values(),
];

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
