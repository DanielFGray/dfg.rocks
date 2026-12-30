import { sql } from "kysely";
import { Schema, Config, Effect, Option, Context, Layer } from "effect";
import { OwnerPool } from "../pools.js";
import { runnerOn } from "@danielfgray/stompbox/db";
import type { DB } from "../../generated/db.js";
import { makeAddJob } from "../addJob.js";

const DEFAULT_INTERVAL_DAYS = 30;

function normalizeIntervalDays(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return DEFAULT_INTERVAL_DAYS;
  }

  return value >= 1 && value <= 365 ? value : DEFAULT_INTERVAL_DAYS;
}

/** This file's owner queries; row-level security does not limit the owner. */

/**
 * Testimonial reminder scheduling service backed by the root database.
 */
export class TestimonialReminder extends Context.Service<TestimonialReminder>()(
  "dfg-rocks/testimonialReminder",
  {
    make: Effect.gen(function* () {
    // The pool is bound here, so the service's methods stay free of
    // OwnerPool in their context: handlers call them where no pool is provided.
    const pool = yield* OwnerPool;
    const owner = runnerOn<DB, never>(Effect.succeed(pool));
    const addJob = makeAddJob(pool);
      const upsertUserReminderState = Effect.fnUntraced(function* (
        userId: string,
        values: {
          testimonial_prompt_enabled: boolean;
          testimonial_next_prompt_at: Date | null;
          testimonial_last_emailed_at?: Date | null;
        },
      ) {
        yield* owner.exec((k) =>
          k
            .insertInto("app_private.user_secrets")
            .values({
              user_id: userId,
              testimonial_prompt_enabled: values.testimonial_prompt_enabled,
              testimonial_next_prompt_at: values.testimonial_next_prompt_at,
              testimonial_last_emailed_at: values.testimonial_last_emailed_at ?? null,
            })
            .onConflict((oc) =>
              oc.column("user_id").doUpdateSet({
                testimonial_prompt_enabled: values.testimonial_prompt_enabled,
                testimonial_next_prompt_at: values.testimonial_next_prompt_at,
                testimonial_last_emailed_at: values.testimonial_last_emailed_at ?? null,
              }),
            ),
        );
      });

      const getIntervalDays = Effect.fn("TestimonialReminder.getIntervalDays")(function* () {
        const row = yield* owner.maybe(
          SettingValue,
          (k) =>
            k
              .selectFrom("app_private.admin_settings")
              .select("value")
              .where("key", "=", "testimonial_reminder_interval_days"),
        );

        return normalizeIntervalDays(Option.getOrUndefined(row)?.value);
      });

      const setIntervalDays = Effect.fn("TestimonialReminder.setIntervalDays")(function* (intervalDays: number) {
        yield* owner.exec((k) =>
          k
            .insertInto("app_private.admin_settings")
            .values({
              key: "testimonial_reminder_interval_days",
              value: sql`${JSON.stringify(intervalDays)}::jsonb`,
            })
            .onConflict((oc) =>
              oc.column("key").doUpdateSet({
                value: sql`${JSON.stringify(intervalDays)}::jsonb`,
              }),
            ),
        );
      });

      const getPromptEnabled = Effect.fn("TestimonialReminder.getPromptEnabled")(function* (userId: string) {
        const row = yield* owner.maybe(
          PromptEnabled,
          (k) =>
            k
              .selectFrom("app_private.user_secrets")
              .select("testimonial_prompt_enabled")
              .where("user_id", "=", userId),
        );

        return Option.getOrUndefined(row)?.testimonial_prompt_enabled ?? false;
      });

      const clearReminderState = Effect.fn("TestimonialReminder.clearReminderState")(function* (userId: string) {
        yield* upsertUserReminderState(userId, {
          testimonial_prompt_enabled: false,
          testimonial_next_prompt_at: null,
          testimonial_last_emailed_at: null,
        });
      });

      const scheduleNextReminder = Effect.fn("TestimonialReminder.scheduleNextReminder")(function* (userId: string) {
        const intervalDays = yield* getIntervalDays();
        const nextPromptAt = new Date(Date.now() + intervalDays * 24 * 60 * 60 * 1000);

        yield* upsertUserReminderState(userId, {
          testimonial_prompt_enabled: false,
          testimonial_next_prompt_at: nextPromptAt,
          testimonial_last_emailed_at: null,
        });
      });

      const rescheduleAll = Effect.fn("TestimonialReminder.rescheduleAll")(function* (intervalDays: number) {
        yield* owner.exec((k) =>
          k
            .insertInto("app_private.user_secrets")
            .columns(["user_id"])
            .expression((eb) => eb.selectFrom("app_public.users as users").select("users.id"))
            .onConflict((oc) => oc.column("user_id").doNothing()),
        );

        yield* owner.exec((k) =>
          k
            .updateTable("app_private.user_secrets as secrets")
            .from("app_public.users as users")
            .leftJoin("app_public.testimonials as testimonials", "testimonials.user_id", "users.id")
            .set({
              testimonial_prompt_enabled: false,
              testimonial_next_prompt_at: sql`
          case
            when users.role in ('student', 'parent')
              and (testimonials.id is null or testimonials.is_approved = false)
              then now() + make_interval(days => ${intervalDays})
            else null
          end
        `,
              testimonial_last_emailed_at: sql`
          case
            when testimonials.id is null or testimonials.is_approved = false
              then secrets.testimonial_last_emailed_at
            else null
          end
        `,
            })
            .whereRef("users.id", "=", "secrets.user_id"),
        );
      });

      return {
        sweep: Effect.fn("TestimonialReminder.sweep")(function* () {
          const days = yield* getIntervalDays();
          const rootUrl = yield* Config.NonEmptyString("VITE_ROOT_URL");
          const users = yield* owner.all(
            ReminderUser,
            (k) =>
              k
                .selectFrom("app_private.user_secrets as secrets")
                .innerJoin("app_public.users as user", "user.id", "secrets.user_id")
                .leftJoin("app_public.testimonials as testimonial", "testimonial.user_id", "user.id")
                .leftJoinLateral(
                  (eb) =>
                    eb
                      .selectFrom("app_public.user_emails")
                      .select("email")
                      .whereRef("user_id", "=", "user.id")
                      .where("is_primary", "=", true)
                      .limit(1)
                      .as("address"),
                  (join) => join.onTrue(),
                )
                .select(["user.id", "user.name", "user.username", "address.email"])
                .where("user.role", "in", ["student", "parent"])
                .where("testimonial.id", "is", null)
                .where("secrets.testimonial_next_prompt_at", "<=", sql<Date>`now()`),
          );
          yield* Effect.forEach(
            users,
            (user) =>
              Effect.gen(function* () {
                if (!user.email)
                  return yield* Effect.logError("Skipping testimonial reminder: no primary email", {
                    userId: user.id,
                  });
                yield* addJob("send_email", {
                  options: {
                    to: user.email,
                    subject: "How would you recommend DFG Music Lessons?",
                  },
                  template: "testimonial_reminder.mjml",
                  variables: {
                    displayName: user.name || user.username,
                    testimonialLink: rootUrl + "/dashboard",
                  },
                });
                yield* owner.exec((k) =>
                  k
                    .updateTable("app_private.user_secrets")
                    .set({
                      testimonial_prompt_enabled: true,
                      testimonial_last_emailed_at: sql`now()`,
                      testimonial_next_prompt_at: sql`now() + make_interval(days => ${days})`,
                    })
                    .where("user_id", "=", user.id),
                );
              }),
            { discard: true },
          );
        }),
        getIntervalDays,
        setIntervalDays,
        getPromptEnabled,
        clearReminderState,
        scheduleNextReminder,
        rescheduleAll,
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}

const SettingValue = Schema.Struct({
  value: Schema.Unknown,
});

const PromptEnabled = Schema.Struct({
  testimonial_prompt_enabled: Schema.Boolean,
});

const ReminderUser = Schema.Struct({
  id: Schema.String,
  name: Schema.NullOr(Schema.String),
  username: Schema.String,
  email: Schema.NullOr(Schema.String),
});
