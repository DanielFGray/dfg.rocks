import { Config, Context, Effect, Layer, Option, Schema as S } from "effect";
import { sql } from "kysely";
import { runnerOn, toDatabaseError } from "@danielfgray/stompbox/db";
import { ownerDb } from "@danielfgray/stompbox/visitor";
import { OwnerPool } from "../pools.js";
import { makeAddJob } from "../addJob.js";
import type { DB } from "../../generated/db.js";
import { BUSINESS_TIME_ZONE } from "../../shared/dateRanges.js";
import { LocationType, locationTypeLabels } from "../../shared/schemas.js";
import { Notices } from "./notices.js";
import { Push } from "./push.js";

const Change = S.Literals(["booked", "moved", "cancelled"]);
type Change = typeof Change.Type;

const ChangedLesson = S.Struct({
  id: S.String,
  scheduled_at: S.DateFromString,
  duration_minutes: S.Finite,
  location_type: LocationType,
  /** Only on a moved lesson: the time it had. */
  previous_scheduled_at: S.optional(S.DateFromString),
});

/**
 * The payload of lessons__notify_change, which the triggers on app_public.lessons queue: the
 * lessons of one student that one statement changed the same way. `actor` is who changed them: a
 * user id, "staff" for some staff member, or null when nobody did (a scheduled job).
 */
export const LessonNotify = S.Struct({
  student_id: S.String,
  actor: S.NullOr(S.String),
  change: Change,
  lessons: S.NonEmptyArray(ChangedLesson),
});

/** The payload of lessons__push: the notice, and the user to push it to. */
export const LessonPush = S.Struct({
  user_id: S.String,
  notice: S.Struct({ title: S.String, body: S.String, tag: S.String, path: S.String }),
});

/**
 * Names who the current transaction's lesson changes are made for, when it has no session of
 * theirs: a user id, or "staff". The lesson triggers leave them out of the notice.
 */
export const actAs = (actor: string) =>
  ownerDb<DB>().exec((k) =>
    k.selectNoFrom(sql<string>`set_config('my.actor', ${actor}, true)`.as("actor")),
  );

/**
 * Tells the student, their parents and staff that lessons were booked, moved or cancelled, never
 * whoever changed them. Each gets an email and a push at once, by their own lesson-change settings.
 */
export class LessonNotices extends Context.Service<LessonNotices>()("dfg-rocks/lessonNotices", {
  make: Effect.gen(function* () {
    const pool = yield* OwnerPool;
    const owner = runnerOn<DB, never>(Effect.succeed(pool));
    const addJob = makeAddJob(pool);
    const notices = yield* Notices;
    const push = yield* Push;
    const rootUrl = Config.NonEmptyString("VITE_ROOT_URL");

    return {
      /**
       * lessons__notify_change: queues each told user's email and push, in one transaction, so a
       * retry sends nothing twice.
       */
      notify: Effect.fn("LessonNotices.notify")(
        function* ({ student_id, actor, change, lessons }: typeof LessonNotify.Type) {
          // A deleted account takes its lessons with it: there is no one to name.
          const student = yield* owner.maybe(S.Struct({ name: S.String }), (k) =>
            k
              .selectFrom("app_public.users")
              .select(displayName.as("name"))
              .where("id", "=", student_id),
          );
          if (Option.isNone(student)) return;

          // The student and, for a student, their parents (as for a message), and all staff.
          const told = yield* owner.all(Told, (k) =>
            k
              .selectFrom("app_public.users as user")
              .leftJoin("app_public.user_emails as address", (join) =>
                join.onRef("address.user_id", "=", "user.id").on("address.is_primary", "=", true),
              )
              .select([
                "user.id",
                displayName.as("name"),
                sql<boolean>`coalesce("user".role in ('admin', 'teacher'), false)`.as("staff"),
                "address.email",
              ])
              .where(
                sql<boolean>`("user".role in ('admin', 'teacher') or "user".id in (select app_private.message_notified_users(${student_id}::uuid)))`,
              ),
          );
          const root = yield* rootUrl.pipe(Effect.orDie);

          yield* Effect.forEach(
            told.filter((user) => user.id !== actor && !(actor === "staff" && user.staff)),
            Effect.fnUntraced(function* (user) {
              const own = user.id === student_id;
              const title = heading(change, lessons.length);
              const lines = lessons.map(describe);
              const path = user.staff ? "/lessons" : "/my-lessons";
              const whose = own ? "" : `${student.value.name}: `;
              yield* addJob("lessons__push", {
                user_id: user.id,
                notice: {
                  title,
                  body: `${whose}${lines[0]}${lines.length > 1 ? `, and ${lines.length - 1} more` : ""}`,
                  // A later change of the same lesson replaces the notification.
                  tag: `lesson-${lessons[0].id}`,
                  path,
                },
              });
              if (!user.email || !(yield* notices.isOn(user.id, "lesson_change", "email"))) return;
              const unsubscribe = yield* notices.unsubscribeEmail(user.id, "lesson_change");
              yield* addJob("send_email", {
                options: {
                  to: user.email,
                  subject: own ? title : `${title} for ${student.value.name}`,
                  headers: unsubscribe.headers,
                },
                template: "lesson_change.mjml",
                variables: {
                  displayName: user.name,
                  heading: own ? title : `${title} for ${student.value.name}`,
                  rows: lines.map((text) => ({ text })),
                  lessonsLink: new URL(path, root).href,
                  unsubscribeLink: unsubscribe.link,
                },
              });
            }),
            { discard: true },
          );
        },
        (effect) => pool.withTransaction(effect).pipe(toDatabaseError),
      ),

      /** lessons__push: pushes the notice to `user_id`'s browsers. */
      push: ({ user_id, notice }: typeof LessonPush.Type) =>
        push.send(user_id, "lesson_change", notice),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(Notices.layer));
}

const displayName = sql<string>`coalesce(nullif(trim(name), ''), username)`;

const Told = S.Struct({
  id: S.String,
  name: S.String,
  staff: S.Boolean,
  email: S.NullOr(S.String),
});

const heading = (change: Change, count: number): string =>
  count === 1 ? `Lesson ${change}` : `${count} lessons ${change}`;

const when = new Intl.DateTimeFormat("en-US", {
  timeZone: BUSINESS_TIME_ZONE,
  weekday: "short",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

/** One lesson as a notice states it, with the time it had when a move changed it. */
const describe = (lesson: typeof ChangedLesson.Type): string => {
  const was = lesson.previous_scheduled_at;
  const moved = was && when.format(was) !== when.format(lesson.scheduled_at);
  return [
    `${when.format(lesson.scheduled_at)}${moved ? ` (was ${when.format(was)})` : ""}`,
    `${lesson.duration_minutes} min`,
    locationTypeLabels[lesson.location_type],
  ].join(" · ");
};
