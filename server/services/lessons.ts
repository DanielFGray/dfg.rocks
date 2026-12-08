import { Clock, Effect, Option, Context, Layer } from "effect";
import { sql } from "kysely";
import { Schema } from "effect";
import { BillingModel, LessonLength, LessonStatus, LocationType } from "../../shared/schemas.js";
import { visitorDb } from "@danielfgray/stompbox/visitor";
import type { DB } from "../../generated/db.js";
import { settleSingleBookingCancellation, singleBookingObligation } from "./singleBookingBills.js";
import { bookingDepositCents } from "../../shared/pricing.js";
import { LessonPolicy } from "./lessonPolicy.js";
import { Conflict, NotFound } from "@danielfgray/stompbox/http";
import { Denied } from "../../shared/api/errors.js";

/**
 * This file's queries, typed by the generated tables and run on the visitor
 * transaction that `withAuthContext` provides: every method here runs inside
 * one request's transaction, and row security limits what it reads.
 */
const visitor = visitorDb<DB>();

const lessonColumns = [
  "id",
  "student_id",
  "gcal_event_id",
  "scheduled_at",
  "duration_minutes",
  "location_type",
  "status",
  "cancellation_reason",
  "cancelled_at",
  "completed_at",
  "cancellation_fee_cents",
  "remainder_due_cents",
  "recurring_schedule_id",
  "recurrence_date",
  "created_at",
] as const;

const myLessonColumns = [
  "id",
  "student_id",
  "gcal_event_id",
  "scheduled_at",
  "duration_minutes",
  "location_type",
  "status",
  "cancellation_reason",
  "cancelled_at",
  "completed_at",
  "cancellation_fee_cents",
  "remainder_due_cents",
  "created_at",
] as const;

const lessonNoteColumns = [
  "id",
  "lesson_id",
  "topics_covered",
  "homework",
  "progress_observations",
  "notes",
  "material_ids",
  "draft",
  "created_at",
  "updated_at",
] as const;

const LessonRow = Schema.Struct({
  id: Schema.String,
  student_id: Schema.String,
  gcal_event_id: Schema.NullOr(Schema.String),
  scheduled_at: Schema.Date,
  duration_minutes: Schema.Finite,
  location_type: LocationType,
  status: LessonStatus,
  cancellation_reason: Schema.NullOr(Schema.String),
  cancelled_at: Schema.NullOr(Schema.Date),
  completed_at: Schema.NullOr(Schema.Date),
  cancellation_fee_cents: Schema.Finite,
  remainder_due_cents: Schema.Finite,
  recurring_schedule_id: Schema.NullOr(Schema.String),
  recurrence_date: Schema.NullOr(Schema.String),
  created_at: Schema.Date,
});

const MyLessonRow = Schema.Struct({
  id: Schema.String,
  student_id: Schema.String,
  gcal_event_id: Schema.NullOr(Schema.String),
  scheduled_at: Schema.Date,
  duration_minutes: Schema.Finite,
  location_type: LocationType,
  status: LessonStatus,
  cancellation_reason: Schema.NullOr(Schema.String),
  cancelled_at: Schema.NullOr(Schema.Date),
  completed_at: Schema.NullOr(Schema.Date),
  cancellation_fee_cents: Schema.Finite,
  remainder_due_cents: Schema.Finite,
  created_at: Schema.Date,
});

const LessonNoteRow = Schema.Struct({
  id: Schema.String,
  lesson_id: Schema.String,
  topics_covered: Schema.NullOr(Schema.String),
  homework: Schema.NullOr(Schema.String),
  progress_observations: Schema.NullOr(Schema.String),
  notes: Schema.NullOr(Schema.String),
  material_ids: Schema.Unknown,
  draft: Schema.Boolean,
  created_at: Schema.Date,
  updated_at: Schema.Date,
});

const LessonLockRow = Schema.Struct({
  id: Schema.String,
  status: LessonStatus,
});

const LessonForCompleteRow = Schema.Struct({
  id: Schema.String,
  student_id: Schema.String,
  location_type: LocationType,
  status: LessonStatus,
});

const RateRow = Schema.Struct({
  rate_cents: Schema.Finite,
  billing_model: BillingModel,
});

const DepositRow = Schema.Struct({
  id: Schema.String,
  amount_cents: Schema.Finite,
});

const ObligationRow = Schema.Struct({
  bill_id: Schema.String,
  payer_id: Schema.String,
  status: Schema.Literals(["cancelled", "draft", "issued", "paid", "void"]),
  total_cents: Schema.Finite,
});

const ActorRow = Schema.Struct({
  user_id: Schema.String,
});

const IdRow = Schema.Struct({
  id: Schema.String,
});

const LessonRateJoinRow = Schema.Struct({
  id: Schema.String,
  scheduled_at: Schema.Date,
  status: LessonStatus,
  rate_cents: Schema.Finite,
  billing_model: BillingModel,
});

const PolicyRateJoinRow = Schema.Struct({
  scheduled_at: Schema.Date,
  status: LessonStatus,
  rate_cents: Schema.Finite,
  billing_model: BillingModel,
});

const DepositAmountRow = Schema.Struct({
  amount_cents: Schema.Finite,
});

const RescheduleExistingRow = Schema.Struct({
  scheduled_at: Schema.Date,
  duration_minutes: Schema.Finite,
  status: LessonStatus,
});

const BookingRateRow = Schema.Struct({ billing_model: BillingModel });

const BookingOptionRow = Schema.Struct({
  location_type: LocationType,
  billing_model: BillingModel,
  lengths: Schema.Array(Schema.Struct({ minutes: LessonLength, price_cents: Schema.Finite })),
});

const SlotFreeRow = Schema.Struct({ free: Schema.Boolean });

const BookingHoldRow = Schema.Struct({
  id: Schema.String,
  deposit_cents: Schema.Finite,
  expires_at: Schema.Date,
});

const MyHoldRow = Schema.Struct({
  id: Schema.String,
  scheduled_at: Schema.Date,
  duration_minutes: Schema.Finite,
  expires_at: Schema.Date,
  checkout_url: Schema.NullOr(Schema.String),
});

const HoldSessionRow = Schema.Struct({ checkout_session_id: Schema.NullOr(Schema.String) });

/**
 * How long a booking holds its slot while the deposit is paid. Stripe's shortest Checkout Session
 * is 30 minutes from its creation; the session is created just after the hold and expires with it.
 */
const holdMinutes = 31;

export class Lessons extends Context.Service<Lessons>()("dfg-rocks/lessons", {
  make: Effect.gen(function* () {
    const lessonPolicy = yield* LessonPolicy;
    return {
      createLesson: Effect.fn("createLesson")(function* (values: {
        studentId: string;
        scheduledAt: Date;
        durationMinutes: number;
        locationType: LocationType;
        gcalEventId: string | null;
      }) {
        const created = yield* visitor.one(LessonRow, (k) =>
          k
            .insertInto("app_public.lessons")
            .values({
              student_id: values.studentId,
              scheduled_at: values.scheduledAt,
              duration_minutes: values.durationMinutes,
              location_type: values.locationType,
              gcal_event_id: values.gcalEventId,
            })
            .returning(lessonColumns),
        );
        // A lesson the admin schedules is billed like a booked one, but holds no deposit.
        yield* visitor.exec((k) => singleBookingObligation(k, created.id));
        return created;
      }),

      updateLesson: Effect.fn("updateLesson")(function* (
        id: string,
        updates: {
          scheduledAt?: Date;
          durationMinutes?: number;
          locationType?: LocationType;
        },
      ) {
        const lessonUpdates: Record<string, unknown> = {};
        if (updates.scheduledAt !== undefined) {
          lessonUpdates.scheduled_at = updates.scheduledAt;
        }
        if (updates.durationMinutes !== undefined) {
          lessonUpdates.duration_minutes = updates.durationMinutes;
        }
        if (updates.locationType !== undefined) {
          lessonUpdates.location_type = updates.locationType;
        }
        const row = yield* visitor.maybe(LessonRow, (k) =>
          k
            .updateTable("app_public.lessons")
            .set(lessonUpdates)
            .where("id", "=", id)
            .returning(lessonColumns),
        );
        return yield* Effect.fromOption(row, () => new NotFound({ message: "Lesson not found" }));
      }),

      deleteLesson: Effect.fn("deleteLesson")(function* (id: string) {
        // Deleting a lesson keeps its bill line (lesson_id becomes null), so
        // cancel the open bill while the line still names the lesson.
        yield* visitor.exec((k) => settleSingleBookingCancellation(k, id));
        const row = yield* visitor.maybe(
          Schema.Struct({ id: Schema.String, gcal_event_id: Schema.NullOr(Schema.String) }),
          (k) =>
            k
              .deleteFrom("app_public.lessons")
              .where("id", "=", id)
              .returning(["id", "gcal_event_id"]),
        );
        return yield* Effect.fromOption(row, () => new NotFound({ message: "Lesson not found" }));
      }),

      cancelLesson: Effect.fn("cancelLesson")(function* (id: string, reason: string | null) {
        const now = new Date();
        const existing = yield* visitor.maybe(LessonLockRow, (k) =>
          k
            .selectFrom("app_public.lessons")
            .select(["id", "status"])
            .where("id", "=", id)
            .forUpdate(),
        );
        const lock = yield* Effect.fromOption(
          existing,
          () => new NotFound({ message: "Lesson not found" }),
        );
        if (lock.status !== "scheduled") {
          return yield* new Conflict({
            message: "Only scheduled lessons can be cancelled",
            reason: "related_data",
          });
        }
        yield* visitor.exec((k) =>
          k
            .updateTable("app_public.lesson_deposits")
            .set({ status: "refunded" })
            .where("lesson_id", "=", lock.id)
            .where("status", "=", "held"),
        );
        yield* visitor.exec((k) => settleSingleBookingCancellation(k, lock.id));
        return yield* visitor.one(LessonRow, (k) =>
          k
            .updateTable("app_public.lessons")
            .set({
              status: "cancelled",
              cancellation_reason: reason ?? "admin",
              cancelled_at: now,
              cancellation_fee_cents: 0,
              remainder_due_cents: 0,
            })
            .where("id", "=", lock.id)
            .returning(lessonColumns),
        );
      }),

      completeLesson: Effect.fn("completeLesson")(function* (id: string) {
        const now = new Date();
        const existing = yield* visitor.maybe(LessonForCompleteRow, (k) =>
          k
            .selectFrom("app_public.lessons")
            .select(["id", "student_id", "location_type", "status"])
            .where("id", "=", id)
            .forUpdate(),
        );
        const lock = yield* Effect.fromOption(
          existing,
          () => new NotFound({ message: "Lesson not found" }),
        );
        if (lock.status !== "scheduled") {
          return yield* new Conflict({
            message: "Only scheduled lessons can be completed",
            reason: "related_data",
          });
        }
        const rate = yield* visitor.maybe(RateRow, (k) =>
          k
            .selectFrom("app_public.student_rates")
            .select(["rate_cents", "billing_model"])
            .where("student_id", "=", lock.student_id)
            .where("location_type", "=", lock.location_type),
        );
        const lessonRate = yield* Effect.fromOption(
          rate,
          () =>
            new Conflict({
              message: "Set a student rate before completing this lesson",
              reason: "related_data",
            }),
        );
        const deposit = yield* visitor.maybe(DepositRow, (k) =>
          k
            .selectFrom("app_public.lesson_deposits")
            .select(["id", "amount_cents"])
            .where("lesson_id", "=", lock.id)
            .where("status", "=", "held")
            .forUpdate(),
        );
        const heldDeposit = Option.getOrNull(deposit);
        if (heldDeposit) {
          yield* visitor.exec((k) =>
            k
              .updateTable("app_public.lesson_deposits")
              .set({ status: "captured" })
              .where("id", "=", heldDeposit.id),
          );

          const obligation = yield* visitor.maybe(ObligationRow, (k) =>
            k
              .selectFrom("app_public.bill_line_items as bli")
              .innerJoin("app_public.bills as b", "b.id", "bli.bill_id")
              .select(["b.id as bill_id", "b.payer_id", "b.status", "b.total_cents"])
              .where("bli.lesson_id", "=", lock.id),
          );
          if (Option.isSome(obligation) && obligation.value.status === "issued") {
            const actor = yield* visitor.one(ActorRow, (k) =>
              k
                .selectFrom(
                  k.selectNoFrom(() => sql<string>`app_public.current_user_id()`.as("uid")).as("t"),
                )
                .select(sql<string>`t.uid`.as("user_id")),
            );
            const credit = yield* visitor.one(IdRow, (k) =>
              k
                .insertInto("app_public.credits")
                .values({
                  payer_id: obligation.value.payer_id,
                  student_id: lock.student_id,
                  amount_cents: heldDeposit.amount_cents,
                  reason: `Captured deposit for single booking ${lock.id}`,
                  created_by: actor.user_id,
                  expires_at: null,
                })
                .returning("id"),
            );
            yield* visitor.exec((k) =>
              k.insertInto("app_public.credit_applications").values({
                credit_id: credit.id,
                bill_id: obligation.value.bill_id,
                amount_cents: heldDeposit.amount_cents,
              }),
            );
            if (obligation.value.total_cents <= heldDeposit.amount_cents) {
              yield* visitor.exec((k) =>
                k
                  .updateTable("app_public.bills")
                  .set({ status: "paid", paid_at: sql`now()` })
                  .where("id", "=", obligation.value.bill_id),
              );
            }
          }
        }
        const remainderDue =
          lessonRate.billing_model === "single_booking"
            ? Math.max(0, lessonRate.rate_cents - (heldDeposit?.amount_cents ?? 0))
            : 0;
        return yield* visitor.one(LessonRow, (k) =>
          k
            .updateTable("app_public.lessons")
            .set({
              status: "completed",
              completed_at: now,
              cancellation_fee_cents: 0,
              remainder_due_cents: remainderDue,
            })
            .where("id", "=", lock.id)
            .returning(lessonColumns),
        );
      }),

      listLessons: Effect.fn("listLessons")(function* (filters: {
        limit: number;
        offset: number;
        studentId?: string;
        status?: LessonStatus;
        from?: Date;
        to?: Date;
      }) {
        return yield* visitor.all(LessonRow, (k) => {
          let query = k
            .selectFrom("app_public.lessons")
            .select(lessonColumns)
            .orderBy("scheduled_at", "desc")
            .limit(filters.limit)
            .offset(filters.offset);
          if (filters.studentId) {
            query = query.where("student_id", "=", filters.studentId);
          }
          if (filters.status) {
            query = query.where("status", "=", filters.status);
          }
          if (filters.from) {
            query = query.where("scheduled_at", ">=", filters.from);
          }
          if (filters.to) {
            query = query.where("scheduled_at", "<", filters.to);
          }
          return query;
        });
      }),

      saveLessonNote: Effect.fn("saveLessonNote")(function* (
        lessonId: string,
        values: {
          topicsCovered: string | null;
          homework: string | null;
          progressObservations: string | null;
          notes: string | null;
          materialIds: string[] | null;
          draft: boolean;
        },
      ) {
        return yield* visitor.one(LessonNoteRow, (k) =>
          k
            .insertInto("app_public.lesson_notes")
            .values({
              lesson_id: lessonId,
              topics_covered: values.topicsCovered,
              homework: values.homework,
              progress_observations: values.progressObservations,
              notes: values.notes,
              material_ids: values.materialIds,
              draft: values.draft,
            })
            .onConflict((oc) =>
              oc.column("lesson_id").doUpdateSet({
                topics_covered: values.topicsCovered,
                homework: values.homework,
                progress_observations: values.progressObservations,
                notes: values.notes,
                material_ids: values.materialIds,
                draft: values.draft,
              }),
            )
            .returning(lessonNoteColumns),
        );
      }),

      getLessonNote: Effect.fn("getLessonNote")(function* (lessonId: string) {
        const row = yield* visitor.maybe(LessonNoteRow, (k) =>
          k
            .selectFrom("app_public.lesson_notes")
            .select(lessonNoteColumns)
            .where("lesson_id", "=", lessonId),
        );
        return yield* Effect.fromOption(
          row,
          () => new NotFound({ message: "Lesson note not found" }),
        );
      }),

      publishLessonNote: Effect.fn("publishLessonNote")(function* (lessonId: string) {
        const row = yield* visitor.maybe(LessonNoteRow, (k) =>
          k
            .updateTable("app_public.lesson_notes")
            .set({ draft: false })
            .where("lesson_id", "=", lessonId)
            .returning(lessonNoteColumns),
        );
        return yield* Effect.fromOption(
          row,
          () => new NotFound({ message: "Lesson note not found" }),
        );
      }),

      myLessons: Effect.fn("myLessons")(function* (
        values: {
          limit: number;
          offset: number;
          status?: string;
          from?: string;
          to?: string;
        },
        studentId?: string,
      ) {
        return yield* visitor.all(MyLessonRow, (k) => {
          let query = k
            .selectFrom("app_public.lessons")
            .select(myLessonColumns)
            .orderBy("scheduled_at", "desc")
            .limit(values.limit)
            .offset(values.offset);
          if (values.status) {
            query = query.where("status", "=", values.status as LessonStatus);
          }
          if (values.from) {
            query = query.where("scheduled_at", ">=", new Date(values.from));
          }
          if (values.to) {
            query = query.where("scheduled_at", "<", new Date(values.to));
          }
          if (studentId) {
            query = query.where("student_id", "=", studentId);
          }
          return query;
        });
      }),

      myLessonById: Effect.fn("myLessonById")(function* (lessonId: string) {
        const row = yield* visitor.maybe(MyLessonRow, (k) =>
          k.selectFrom("app_public.lessons").select(myLessonColumns).where("id", "=", lessonId),
        );
        return yield* Effect.fromOption(row, () => new NotFound({ message: "Lesson not found" }));
      }),

      myLessonNotes: Effect.fn("myLessonNotes")(function* (lessonId: string) {
        const row = yield* visitor.maybe(LessonNoteRow, (k) =>
          k
            .selectFrom("app_public.lesson_notes")
            .select(lessonNoteColumns)
            .where("lesson_id", "=", lessonId),
        );
        return yield* Effect.fromOption(
          row,
          () => new NotFound({ message: "Lesson note not found" }),
        );
      }),

      myLessonNotesList: Effect.fn("myLessonNotesList")(function* (
        values: {
          limit: number;
          offset: number;
        },
        studentId?: string,
      ) {
        return yield* visitor.all(LessonNoteRow, (k) => {
          let q = k
            .selectFrom("app_public.lesson_notes as ln")
            .innerJoin("app_public.lessons as l", "l.id", "ln.lesson_id")
            .select(lessonNoteColumns.map((column) => `ln.${column}` as const))
            .orderBy("l.scheduled_at", "desc")
            .limit(values.limit)
            .offset(values.offset);
          if (studentId) {
            q = q.where("l.student_id", "=", studentId);
          }
          return q;
        });
      }),

      myLessonCancellationPolicy: Effect.fn("myLessonCancellationPolicy")(function* (values: {
        studentId: string;
        lessonId: string;
      }) {
        const row = yield* visitor.maybe(PolicyRateJoinRow, (k) =>
          k
            .selectFrom("app_public.lessons as l")
            .innerJoin("app_public.student_rates as sr", (join) =>
              join
                .onRef("sr.student_id", "=", "l.student_id")
                .onRef("sr.location_type", "=", "l.location_type"),
            )
            .select(["l.scheduled_at", "l.status", "sr.rate_cents", "sr.billing_model"])
            .where("l.id", "=", values.lessonId)
            .where("l.student_id", "=", values.studentId),
        );
        const lesson = yield* Effect.fromOption(
          row,
          () => new NotFound({ message: "Lesson not found" }),
        );
        if (lesson.status !== "scheduled") {
          return yield* new Conflict({
            message: "Only scheduled lessons can be cancelled",
            reason: "related_data",
          });
        }
        const now = new Date(yield* Clock.currentTimeMillis);
        if (lesson.scheduled_at.getTime() <= now.getTime()) {
          return yield* new Conflict({
            message: "Only future lessons can be cancelled",
            reason: "related_data",
          });
        }
        const deposit = yield* visitor.maybe(DepositAmountRow, (k) =>
          k
            .selectFrom("app_public.lesson_deposits")
            .select("amount_cents")
            .where("lesson_id", "=", values.lessonId)
            .where("status", "=", "held"),
        );
        return yield* lessonPolicy.evaluate({
          billingModel: lesson.billing_model,
          scheduledAt: lesson.scheduled_at,
          rateCents: lesson.rate_cents,
          heldDepositCents: Option.getOrNull(deposit)?.amount_cents ?? null,
          now,
        });
      }),

      cancelMyLesson: Effect.fn("cancelMyLesson")(function* (values: {
        studentId: string;
        lessonId: string;
        reason: string | null;
      }) {
        const settings = yield* lessonPolicy.getSettings();
        const now = new Date(yield* Clock.currentTimeMillis);
        const row = yield* visitor.maybe(LessonRateJoinRow, (k) =>
          k
            .selectFrom("app_public.lessons as l")
            .innerJoin("app_public.student_rates as sr", (join) =>
              join
                .onRef("sr.student_id", "=", "l.student_id")
                .onRef("sr.location_type", "=", "l.location_type"),
            )
            .select(["l.id", "l.scheduled_at", "l.status", "sr.rate_cents", "sr.billing_model"])
            .where("l.id", "=", values.lessonId)
            .where("l.student_id", "=", values.studentId)
            .forUpdate(),
        );
        const lesson = yield* Effect.fromOption(
          row,
          () => new NotFound({ message: "Lesson not found" }),
        );
        if (lesson.status !== "scheduled") {
          return yield* new Conflict({
            message: "Only scheduled lessons can be cancelled",
            reason: "related_data",
          });
        }
        if (lesson.scheduled_at.getTime() <= now.getTime()) {
          return yield* new Conflict({
            message: "Only future lessons can be cancelled",
            reason: "related_data",
          });
        }
        const deposit = yield* visitor.maybe(DepositRow, (k) =>
          k
            .selectFrom("app_public.lesson_deposits")
            .select(["id", "amount_cents"])
            .where("lesson_id", "=", lesson.id)
            .where("status", "=", "held")
            .forUpdate(),
        );
        const heldDeposit = Option.getOrNull(deposit);
        const policy = yield* lessonPolicy.evaluate({
          billingModel: lesson.billing_model,
          scheduledAt: lesson.scheduled_at,
          rateCents: lesson.rate_cents,
          heldDepositCents: heldDeposit?.amount_cents ?? null,
          settings,
          now,
        });
        if (heldDeposit && policy.deposit_outcome !== "none") {
          const depositOutcome = policy.deposit_outcome;
          yield* visitor.exec((k) =>
            k
              .updateTable("app_public.lesson_deposits")
              .set({ status: depositOutcome })
              .where("id", "=", heldDeposit.id),
          );
          if (lesson.billing_model === "single_booking") {
            yield* visitor.exec((k) =>
              settleSingleBookingCancellation(
                k,
                lesson.id,
                depositOutcome === "captured" ? heldDeposit.amount_cents : 0,
              ),
            );
          }
        }
        return yield* visitor.one(LessonRow, (k) =>
          k
            .updateTable("app_public.lessons")
            .set({
              status: "cancelled",
              cancellation_reason: values.reason ?? "student",
              cancelled_at: now,
              cancellation_fee_cents: policy.fee_outcome === "recorded" ? policy.amount_cents : 0,
              remainder_due_cents: 0,
            })
            .where("id", "=", lesson.id)
            .returning(lessonColumns),
        );
      }),

      rescheduleMyLesson: Effect.fn("rescheduleMyLesson")(function* (values: {
        studentId: string;
        lessonId: string;
        scheduledAt: Date;
      }) {
        const now = new Date(yield* Clock.currentTimeMillis);
        if (!Number.isFinite(values.scheduledAt.getTime()) || values.scheduledAt <= now) {
          return yield* new Denied({ message: "The new lesson time must be in the future" });
        }
        const existing = yield* visitor.maybe(RescheduleExistingRow, (k) =>
          k
            .selectFrom("app_public.lessons")
            .select(["scheduled_at", "duration_minutes", "status"])
            .where("id", "=", values.lessonId)
            .where("student_id", "=", values.studentId),
        );
        const found = yield* Effect.fromOption(
          existing,
          () => new NotFound({ message: "Lesson not found" }),
        );
        if (found.status !== "scheduled" || found.scheduled_at <= now) {
          return yield* new Conflict({
            message: "Only future scheduled lessons can be rescheduled",
            reason: "related_data",
          });
        }
        if (
          yield* lessonPolicy.hasScheduledOverlap({
            lessonId: values.lessonId,
            scheduledAt: values.scheduledAt,
            durationMinutes: found.duration_minutes,
          })
        ) {
          return yield* new Conflict({
            message: "The new lesson time overlaps another lesson",
            reason: "related_data",
          });
        }

        const oldStart = found.scheduled_at;

        const settings = yield* lessonPolicy.getSettings();
        const row = yield* visitor.one(LessonRateJoinRow, (k) =>
          k
            .selectFrom("app_public.lessons as l")
            .innerJoin("app_public.student_rates as sr", (join) =>
              join
                .onRef("sr.student_id", "=", "l.student_id")
                .onRef("sr.location_type", "=", "l.location_type"),
            )
            .select(["l.id", "l.scheduled_at", "l.status", "sr.rate_cents", "sr.billing_model"])
            .where("l.id", "=", values.lessonId)
            .where("l.student_id", "=", values.studentId)
            .forUpdate(),
        );
        if (row.status !== "scheduled" || row.scheduled_at.getTime() !== oldStart.getTime()) {
          return yield* new Conflict({
            message: "Lesson changed while it was being rescheduled",
            reason: "related_data",
          });
        }
        if (row.billing_model === "single_booking") {
          const deposit = yield* visitor.maybe(DepositRow, (k) =>
            k
              .selectFrom("app_public.lesson_deposits")
              .select(["id", "amount_cents"])
              .where("lesson_id", "=", row.id)
              .where("status", "=", "held")
              .forUpdate(),
          );
          const heldDeposit = Option.getOrNull(deposit);
          const policy = yield* lessonPolicy.evaluate({
            billingModel: row.billing_model,
            scheduledAt: oldStart,
            rateCents: row.rate_cents,
            heldDepositCents: heldDeposit?.amount_cents ?? null,
            settings,
            now,
          });
          if (heldDeposit && policy.deposit_outcome !== "none") {
            const depositOutcome = policy.deposit_outcome;
            yield* visitor.exec((k) =>
              k
                .updateTable("app_public.lesson_deposits")
                .set({ status: depositOutcome })
                .where("id", "=", heldDeposit.id),
            );
          }
          yield* visitor.exec((k) =>
            k.insertInto("app_public.lesson_deposits").values({
              lesson_id: row.id,
              amount_cents: bookingDepositCents,
              status: "held",
            }),
          );
        }
        return yield* visitor.one(LessonRow, (k) =>
          k
            .updateTable("app_public.lessons")
            .set({
              scheduled_at: values.scheduledAt,
              cancellation_fee_cents: 0,
              remainder_due_cents: 0,
            })
            .where("id", "=", row.id)
            .returning(lessonColumns),
        );
      }),

      /**
       * Books a slot for a student. A pay-per-lesson rate needs a deposit, so the slot is held
       * (Held) until Stripe confirms the payment and the webhook writes the lesson; any other rate
       * books the lesson at once (Booked). The slot check locks booking for the transaction, so a
       * concurrent booking of an overlapping slot waits and then sees this one.
       */
      /**
       * The places the student has a rate for, each with what every bookable length adds to the
       * payer's bills (see BookingOption). A place with no rate is not offered.
       */
      bookingOptions: Effect.fn("bookingOptions")(function* (studentId: string) {
        return yield* visitor.all(BookingOptionRow, (k) =>
          k
            .selectFrom("app_public.student_rates as sr")
            .select((eb) => [
              "sr.location_type",
              "sr.billing_model",
              // A monthly plan covers its own length; only the minutes over it cost more.
              sql<(typeof BookingOptionRow)["Encoded"]["lengths"]>`(
                select jsonb_agg(jsonb_build_object(
                  'minutes', length.minutes,
                  'price_cents', app_public.lesson_price_cents(
                    sr.rate_cents,
                    sr.lesson_duration_minutes,
                    case when sr.billing_model = 'single_booking' then length.minutes
                         else greatest(length.minutes - sr.lesson_duration_minutes, 0) end
                  )
                ) order by length.minutes)
                from unnest(${eb.val(LessonLength.literals)}::integer[]) as length(minutes)
              )`.as("lengths"),
            ])
            .where("sr.student_id", "=", studentId)
            .orderBy("sr.location_type"),
        );
      }),

      bookLesson: Effect.fn("bookLesson")(function* (values: {
        userId: string;
        scheduledAt: Date;
        durationMinutes: number;
        locationType: LocationType;
      }) {
        const rate = yield* visitor.maybe(BookingRateRow, (k) =>
          k
            .selectFrom("app_public.student_rates")
            .select(["billing_model"])
            .where("student_id", "=", values.userId)
            .where("location_type", "=", values.locationType),
        );
        if (Option.isNone(rate)) {
          return yield* new NotFound({
            message: "No rate configured for this location type. Please contact your teacher.",
          });
        }

        const slot = yield* visitor.one(SlotFreeRow, (k) =>
          k.selectNoFrom((eb) =>
            eb
              .fn<boolean>("app_public.booking_slot_is_free", [
                eb.val(values.scheduledAt),
                eb.val(values.durationMinutes),
              ])
              .as("free"),
          ),
        );
        if (!slot.free) {
          return yield* new Denied({ message: "This time slot is no longer available" });
        }

        if (rate.value.billing_model === "single_booking") {
          const now = yield* Clock.currentTimeMillis;
          const hold = yield* visitor.one(BookingHoldRow, (k) =>
            k
              .insertInto("app_public.booking_holds")
              .values({
                student_id: values.userId,
                scheduled_at: values.scheduledAt,
                duration_minutes: values.durationMinutes,
                location_type: values.locationType,
                deposit_cents: bookingDepositCents,
                expires_at: new Date(now + holdMinutes * 60_000),
              })
              .returning(["id", "deposit_cents", "expires_at"]),
          );
          return { _tag: "Held", hold } as const;
        }

        const lesson = yield* visitor.one(MyLessonRow, (k) =>
          k
            .insertInto("app_public.lessons")
            .values({
              student_id: values.userId,
              scheduled_at: values.scheduledAt,
              duration_minutes: values.durationMinutes,
              location_type: values.locationType,
              status: "scheduled",
            })
            .returning(myLessonColumns),
        );
        return { _tag: "Booked", lesson } as const;
      }),

      /** The live holds the caller booked, newest first, for the booking page to offer. */
      myHolds: Effect.fn("myHolds")(function* () {
        return yield* visitor.all(MyHoldRow, (k) =>
          k
            .selectFrom("app_public.booking_holds")
            .select(["id", "scheduled_at", "duration_minutes", "expires_at", "checkout_url"])
            // Staff may read every hold; this list is the caller's own bookings.
            .where("booked_by", "=", sql<string>`app_public.current_user_id()`)
            .where("expires_at", ">", sql<Date>`now()`)
            .orderBy("created_at", "desc"),
        );
      }),

      /** The Checkout Session of a hold the caller booked; NotFound when there is none. */
      myHoldSession: Effect.fn("myHoldSession")(function* (holdId: string) {
        const hold = yield* visitor.maybe(HoldSessionRow, (k) =>
          k
            .selectFrom("app_public.booking_holds")
            .select(["checkout_session_id"])
            .where("id", "=", holdId)
            .where("booked_by", "=", sql<string>`app_public.current_user_id()`),
        );
        if (Option.isNone(hold)) {
          return yield* new NotFound({ message: "This held slot has already been released" });
        }
        return Option.fromNullishOr(hold.value.checkout_session_id);
      }),

      /** Records the Checkout Session Stripe created for a hold. */
      attachCheckout: Effect.fn("attachCheckout")(function* (values: {
        holdId: string;
        sessionId: string;
        url: string;
      }) {
        yield* visitor.exec((k) =>
          k
            .updateTable("app_public.booking_holds")
            .set({ checkout_session_id: values.sessionId, checkout_url: values.url })
            .where("id", "=", values.holdId),
        );
      }),

      /**
       * Removes a hold the caller booked, so its slot frees at once: one whose Checkout Session
       * could not be created, or one the payer released after expiring its session.
       */
      releaseHold: Effect.fn("releaseHold")(function* (holdId: string) {
        yield* visitor.exec((k) =>
          k.deleteFrom("app_public.booking_holds").where("id", "=", holdId),
        );
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(LessonPolicy.layer));
}
