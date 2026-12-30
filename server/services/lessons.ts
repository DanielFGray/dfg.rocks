import { Clock, Effect, Option, Context, Layer } from "effect";
import { sql, type Kysely } from "kysely";
import { Schema } from "effect";
import { BillingModel, LessonLength, LessonStatus, LocationType } from "../../shared/schemas.js";
import { visitorDb } from "@danielfgray/stompbox/visitor";
import type { PublicDB } from "../visitor.js";
import type { DB } from "../../generated/db.js";
import { billCompletedLesson, cancelLessonBill } from "./lessonBills.js";
import { bookingDepositCents } from "../../shared/pricing.js";
import { LessonPolicy } from "./lessonPolicy.js";
import { Conflict, NotFound } from "@danielfgray/stompbox/http";
import { Denied } from "../../shared/api/errors.js";

/**
 * This file's queries, typed by the generated tables and run on the visitor
 * transaction that `withAuthContext` provides: every method here runs inside
 * one request's transaction, and row security limits what it reads.
 */
const visitor = visitorDb<PublicDB>();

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

const DepositRow = Schema.Struct({
  id: Schema.String,
  amount_cents: Schema.Finite,
});

/** The lesson app_public.book_hold_with_credit booked, or null when the credit was too little. */
const CreditBookingRow = Schema.Struct({
  lesson_id: Schema.NullOr(Schema.String),
});

const IdRow = Schema.Struct({
  id: Schema.String,
});

const LessonRateJoinRow = Schema.Struct({
  id: Schema.String,
  scheduled_at: Schema.Date,
  status: LessonStatus,
  /** The lesson's price at its length (app_public.lesson_price_cents). */
  price_cents: Schema.Finite,
  billing_model: BillingModel,
});

const RescheduleRow = Schema.Struct({
  ...LessonRateJoinRow.fields,
  duration_minutes: Schema.Finite,
});

const PolicyRateJoinRow = Schema.Struct({
  scheduled_at: Schema.Date,
  status: LessonStatus,
  /** The lesson's price at its length (app_public.lesson_price_cents). */
  price_cents: Schema.Finite,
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

export const BookingOptionRow = Schema.Struct({
  location_type: LocationType,
  billing_model: BillingModel,
  lengths: Schema.Array(Schema.Struct({ minutes: LessonLength, price_cents: Schema.Finite })),
  mileage_cents: Schema.NullOr(Schema.Finite),
});

const SlotFreeRow = Schema.Struct({ free: Schema.Boolean });

/** What a student, or a visitor who has not signed in, pays at each place (app_public.booking_rates). */
const bookingRates = (studentId: string | null) =>
  sql<{
    location_type: LocationType;
    billing_model: BillingModel;
    rate_cents: number;
    lesson_duration_minutes: number;
  }>`app_public.booking_rates(${studentId})`.as("rate");

/**
 * The places that have a rate for the student, each with what every bookable length adds to the
 * payer's bills (see BookingOption). A null student is a visitor who has not signed in: the studio
 * defaults, with home-visit mileage unknown.
 */
export const bookingOptionsQuery = (k: Kysely<PublicDB>, studentId: string | null) =>
  k
    .selectFrom(bookingRates(studentId))
    .select((eb) => [
      "rate.location_type",
      "rate.billing_model",
      // A monthly plan covers its own length; only the minutes over it cost more.
      sql<(typeof BookingOptionRow)["Encoded"]["lengths"]>`(
        select jsonb_agg(jsonb_build_object(
          'minutes', length.minutes,
          'price_cents', app_public.lesson_price_cents(
            rate.rate_cents,
            rate.lesson_duration_minutes,
            case when rate.billing_model = 'single_booking' then length.minutes
                 else greatest(length.minutes - rate.lesson_duration_minutes, 0) end
          )
        ) order by length.minutes)
        from unnest(${eb.val(LessonLength.literals)}::integer[]) as length(minutes)
      )`.as("lengths"),
      sql<number | null>`case when rate.location_type = 'in_person_teacher_travels'
        then ${
          studentId === null
            ? sql`null::integer`
            : sql`app_public.home_visit_mileage_cents(${studentId})`
        } else 0 end`.as("mileage_cents"),
    ])
    .orderBy("rate.location_type");

/** A deposit that `app_public.settle_lesson_deposit` just settled. */
const SettledDepositRow = Schema.Struct({
  deposit_id: Schema.String,
  amount_cents: Schema.Finite,
  stripe_payment_intent_id: Schema.NullOr(Schema.String),
});

/** A deposit that staff refunds to the card: Stripe still has to be asked for the money. */
export type CardRefund = {
  readonly depositId: string;
  readonly paymentIntentId: string;
  readonly amountCents: number;
};

/** How staff return a held deposit when they cancel a lesson. */
export type StaffDepositOutcome = "card" | "credit";

const HeldDepositRow = Schema.Struct({
  id: Schema.String,
  amount_cents: Schema.Finite,
  stripe_payment_intent_id: Schema.NullOr(Schema.String),
});

const PendingRefundRow = Schema.Struct({
  id: Schema.String,
  amount_cents: Schema.Finite,
  stripe_payment_intent_id: Schema.NullOr(Schema.String),
});

const ScheduleRow = Schema.Struct({
  scheduled_at: Schema.Date,
  duration_minutes: Schema.Finite,
});

/**
 * Whether a slot is free of scheduled lessons and live holds, under the booking lock. The lesson
 * being moved (if any) does not count against its own new time.
 */
const slotIsFree = (start: Date, minutes: number, exceptLessonId: string | null) =>
  visitor
    .one(SlotFreeRow, (k) =>
      k.selectNoFrom((eb) =>
        eb
          .fn<boolean>("app_public.booking_slot_is_free", [
            eb.val(start),
            eb.val(minutes),
            eb.val(exceptLessonId),
          ])
          .as("free"),
      ),
    )
    .pipe(Effect.map((row) => row.free));

/** Settles the lesson's held deposit as `outcome`; none when the lesson holds no deposit. */
const settleDeposit = (lessonId: string, outcome: "credit" | "card" | "kept") =>
  visitor.maybe(SettledDepositRow, (k) =>
    k
      .selectFrom(
        sql<{
          deposit_id: string;
          amount_cents: number;
          stripe_payment_intent_id: string | null;
        }>`app_public.settle_lesson_deposit(${lessonId}, ${outcome})`.as("settled"),
      )
      .selectAll(),
  );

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

const HoldSessionRow = Schema.Struct({
  checkout_session_id: Schema.NullOr(Schema.String),
});

/**
 * How long a booking holds its slot while the deposit is paid. Stripe's shortest Checkout Session
 * is 30 minutes from its creation; the session is created just after the hold and expires with it.
 */
const holdMinutes = 31;

export class Lessons extends Context.Service<Lessons>()("dfg-rocks/lessons", {
  make: Effect.gen(function* () {
    const lessonPolicy = yield* LessonPolicy;
    return {
      createLesson: Effect.fn("Lessons.createLesson")(function* (values: {
        studentId: string;
        scheduledAt: Date;
        durationMinutes: number;
        locationType: LocationType;
        gcalEventId: string | null;
      }) {
        if (!(yield* slotIsFree(values.scheduledAt, values.durationMinutes, null))) {
          return yield* new Denied({
            message: "That time is taken by a lesson or a held booking",
          });
        }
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
        return created;
      }),

      updateLesson: Effect.fn("Lessons.updateLesson")(function* (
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
        if (updates.scheduledAt !== undefined || updates.durationMinutes !== undefined) {
          const readSchedule = (lock: boolean) =>
            visitor.maybe(ScheduleRow, (k) => {
              const query = k
                .selectFrom("app_public.lessons")
                .select(["scheduled_at", "duration_minutes"])
                .where("id", "=", id);
              return lock ? query.forUpdate() : query;
            });
          // The slot the lesson would take: the edit's values over the lesson's own.
          const slot = (lesson: typeof ScheduleRow.Type) => ({
            start: updates.scheduledAt ?? lesson.scheduled_at,
            minutes: updates.durationMinutes ?? lesson.duration_minutes,
          });
          const current = yield* readSchedule(false);
          if (Option.isSome(current)) {
            const checked = slot(current.value);
            // Takes the booking lock, so it comes before the row lock below.
            const free = yield* slotIsFree(checked.start, checked.minutes, id);
            const locked = yield* readSchedule(true);
            if (Option.isSome(locked)) {
              const taken = slot(locked.value);
              if (
                taken.start.getTime() !== checked.start.getTime() ||
                taken.minutes !== checked.minutes
              ) {
                return yield* new Conflict({
                  message: "Lesson changed while it was being edited",
                  reason: "related_data",
                });
              }
            }
            if (!free) {
              return yield* new Denied({
                message: "That time is taken by a lesson or a held booking",
              });
            }
          }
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

      deleteLesson: Effect.fn("Lessons.deleteLesson")(function* (id: string) {
        // Deleting a lesson deletes its deposit row, so a held deposit would vanish with its money.
        const held = yield* visitor.maybe(IdRow, (k) =>
          k
            .selectFrom("app_public.lesson_deposits")
            .select("id")
            .where("lesson_id", "=", id)
            .where("status", "=", "held"),
        );
        if (Option.isSome(held)) {
          return yield* new Conflict({
            message: "Cancel the lesson to return its deposit before you delete it",
            reason: "related_data",
          });
        }
        // Deleting a lesson keeps its bill line (lesson_id becomes null), so
        // cancel the open bill while the line still names the lesson.
        yield* visitor.exec((k) => cancelLessonBill(k, id));
        const row = yield* visitor.maybe(
          Schema.Struct({
            id: Schema.String,
            gcal_event_id: Schema.NullOr(Schema.String),
          }),
          (k) =>
            k
              .deleteFrom("app_public.lessons")
              .where("id", "=", id)
              .returning(["id", "gcal_event_id"]),
        );
        return yield* Effect.fromOption(row, () => new NotFound({ message: "Lesson not found" }));
      }),

      /**
       * The deposit a staff cancel has to return, if any: what the cancel dialog offers a choice
       * for. A held deposit is settled by `cancelLesson`; `refundOwed` is a card refund that an
       * earlier cancel committed but Stripe never confirmed.
       */
      lessonDeposit: Effect.fn("Lessons.lessonDeposit")(function* (lessonId: string) {
        const held = yield* visitor.maybe(HeldDepositRow, (k) =>
          k
            .selectFrom("app_public.lesson_deposits")
            .select(["id", "amount_cents", "stripe_payment_intent_id"])
            .where("lesson_id", "=", lessonId)
            .where("status", "=", "held"),
        );
        return Option.map(held, (deposit) => ({
          amount_cents: deposit.amount_cents,
          paid_by_card: deposit.stripe_payment_intent_id !== null,
        }));
      }),

      /**
       * Cancels a lesson for staff and settles its held deposit as `deposit`: refund to the card or
       * account credit. A lesson with a held deposit needs the choice. A card refund is committed
       * here as "refunded, Stripe not yet asked" and returned as `refund`: the caller asks Stripe
       * after this transaction commits, then stores the answer with `recordCardRefund`. Cancelling
       * a lesson again while its card refund is still owed returns that refund to retry.
       */
      cancelLesson: Effect.fn("Lessons.cancelLesson")(function* (
        id: string,
        options: { reason: string | null; deposit: StaffDepositOutcome | null },
      ) {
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
        if (lock.status === "cancelled") {
          const owed = yield* visitor.maybe(PendingRefundRow, (k) =>
            k
              .selectFrom("app_public.lesson_deposits")
              .select(["id", "amount_cents", "stripe_payment_intent_id"])
              .where("lesson_id", "=", lock.id)
              .where("status", "=", "refunded")
              .where("refund_method", "=", "card")
              .where("stripe_refund_id", "is", null),
          );
          if (Option.isSome(owed) && owed.value.stripe_payment_intent_id !== null) {
            const lesson = yield* visitor.one(LessonRow, (k) =>
              k.selectFrom("app_public.lessons").select(lessonColumns).where("id", "=", lock.id),
            );
            return {
              lesson,
              refund: {
                depositId: owed.value.id,
                paymentIntentId: owed.value.stripe_payment_intent_id,
                amountCents: owed.value.amount_cents,
              } satisfies CardRefund,
            };
          }
        }
        if (lock.status !== "scheduled") {
          return yield* new Conflict({
            message: "Only scheduled lessons can be cancelled",
            reason: "related_data",
          });
        }
        const held = yield* visitor.maybe(HeldDepositRow, (k) =>
          k
            .selectFrom("app_public.lesson_deposits")
            .select(["id", "amount_cents", "stripe_payment_intent_id"])
            .where("lesson_id", "=", lock.id)
            .where("status", "=", "held"),
        );
        if (Option.isSome(held) && options.deposit === null) {
          return yield* new Denied({
            message: "Choose whether to refund the deposit to the card or give account credit",
          });
        }
        if (
          Option.isSome(held) &&
          options.deposit === "card" &&
          held.value.stripe_payment_intent_id === null
        ) {
          return yield* new Conflict({
            message: "This deposit was not paid through Stripe, so give account credit instead",
            reason: "related_data",
          });
        }
        const settled = Option.isSome(held)
          ? yield* settleDeposit(lock.id, options.deposit === "card" ? "card" : "credit")
          : Option.none();
        // A lesson booked before bills moved to completion still has its booking-time bill.
        yield* visitor.exec((k) => cancelLessonBill(k, lock.id));
        const lesson = yield* visitor.one(LessonRow, (k) =>
          k
            .updateTable("app_public.lessons")
            .set({
              status: "cancelled",
              cancellation_reason: options.reason ?? "admin",
              cancelled_at: now,
              cancellation_fee_cents: 0,
              remainder_due_cents: 0,
            })
            .where("id", "=", lock.id)
            .returning(lessonColumns),
        );
        const refund =
          Option.isSome(settled) &&
          options.deposit === "card" &&
          settled.value.stripe_payment_intent_id !== null
            ? ({
                depositId: settled.value.deposit_id,
                paymentIntentId: settled.value.stripe_payment_intent_id,
                amountCents: settled.value.amount_cents,
              } satisfies CardRefund)
            : null;
        return { lesson, refund };
      }),

      /** Stores the Stripe refund that returned a deposit to the card. */
      recordCardRefund: Effect.fn("Lessons.recordCardRefund")(function* (
        depositId: string,
        stripeRefundId: string,
      ) {
        yield* visitor.exec((k) =>
          k
            .updateTable("app_public.lesson_deposits")
            .set({ stripe_refund_id: stripeRefundId })
            .where("id", "=", depositId)
            .where("refund_method", "=", "card"),
        );
      }),

      /**
       * Marks a scheduled lesson completed and bills it (`app_public.bill_completed_lesson`), in
       * the one visitor transaction: a lesson that cannot be billed (no rate, unknown mileage)
       * stays scheduled.
       */
      completeLesson: Effect.fn("Lessons.completeLesson")(function* (id: string) {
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
            message: "Only scheduled lessons can be completed",
            reason: "related_data",
          });
        }
        yield* visitor.exec((k) =>
          k
            .updateTable("app_public.lessons")
            .set({
              status: "completed",
              completed_at: now,
              cancellation_fee_cents: 0,
            })
            .where("id", "=", lock.id),
        );
        yield* visitor.exec((k) => billCompletedLesson(k, lock.id));
        return yield* visitor.one(LessonRow, (k) =>
          k.selectFrom("app_public.lessons").select(lessonColumns).where("id", "=", lock.id),
        );
      }),

      listLessons: Effect.fn("Lessons.listLessons")(function* (filters: {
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

      saveLessonNote: Effect.fn("Lessons.saveLessonNote")(function* (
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

      getLessonNote: Effect.fn("Lessons.getLessonNote")(function* (lessonId: string) {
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

      publishLessonNote: Effect.fn("Lessons.publishLessonNote")(function* (lessonId: string) {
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

      myLessons: Effect.fn("Lessons.myLessons")(function* (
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

      myLessonById: Effect.fn("Lessons.myLessonById")(function* (lessonId: string) {
        const row = yield* visitor.maybe(MyLessonRow, (k) =>
          k.selectFrom("app_public.lessons").select(myLessonColumns).where("id", "=", lessonId),
        );
        return yield* Effect.fromOption(row, () => new NotFound({ message: "Lesson not found" }));
      }),

      myLessonNotes: Effect.fn("Lessons.myLessonNotes")(function* (lessonId: string) {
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

      myLessonNotesList: Effect.fn("Lessons.myLessonNotesList")(function* (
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

      myLessonCancellationPolicy: Effect.fn("Lessons.myLessonCancellationPolicy")(
        function* (values: { studentId: string; lessonId: string }) {
          const row = yield* visitor.maybe(PolicyRateJoinRow, (k) =>
            k
              .selectFrom("app_public.lessons as l")
              .innerJoin("app_public.student_rates as sr", (join) =>
                join
                  .onRef("sr.student_id", "=", "l.student_id")
                  .onRef("sr.location_type", "=", "l.location_type"),
              )
              .select([
                "l.scheduled_at",
                "l.status",
                "sr.billing_model",
                sql<number>`app_public.lesson_price_cents(sr.rate_cents, sr.lesson_duration_minutes, l.duration_minutes)`.as(
                  "price_cents",
                ),
              ])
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
            priceCents: lesson.price_cents,
            heldDepositCents: Option.getOrNull(deposit)?.amount_cents ?? null,
            now,
          });
        },
      ),

      cancelMyLesson: Effect.fn("Lessons.cancelMyLesson")(function* (values: {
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
            .select([
              "l.id",
              "l.scheduled_at",
              "l.status",
              "sr.billing_model",
              sql<number>`app_public.lesson_price_cents(sr.rate_cents, sr.lesson_duration_minutes, l.duration_minutes)`.as(
                "price_cents",
              ),
            ])
            .where("l.id", "=", values.lessonId)
            .where("l.student_id", "=", values.studentId)
            // Locks the lesson only: a student cannot update a rate row, and FOR UPDATE on it
            // would hide the whole row from them under row security.
            .forUpdate("l"),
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
          priceCents: lesson.price_cents,
          heldDepositCents: heldDeposit?.amount_cents ?? null,
          settings,
          now,
        });
        if (lesson.billing_model === "single_booking") {
          // A student's deposit becomes credit 24 h or more ahead; later, the teacher keeps it.
          // Either way the rest of the lesson is not owed. A lesson has a bill only when it was
          // booked before bills moved to completion; cancelling it cancels that bill.
          if (heldDeposit) {
            yield* settleDeposit(
              lesson.id,
              policy.deposit_outcome === "captured" ? "kept" : "credit",
            );
          }
          yield* visitor.exec((k) => cancelLessonBill(k, lesson.id));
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

      rescheduleMyLesson: Effect.fn("Lessons.rescheduleMyLesson")(function* (values: {
        studentId: string;
        lessonId: string;
        scheduledAt: Date;
      }) {
        const now = new Date(yield* Clock.currentTimeMillis);
        if (!Number.isFinite(values.scheduledAt.getTime()) || values.scheduledAt <= now) {
          return yield* new Denied({
            message: "The new lesson time must be in the future",
          });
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
        const oldStart = found.scheduled_at;

        const settings = yield* lessonPolicy.getSettings();
        // Takes the booking lock before any row lock, as every caller of the slot check must:
        // a booker who holds it may be waiting to write this lesson (docs/design/paid-booking.md).
        const free = yield* slotIsFree(values.scheduledAt, found.duration_minutes, values.lessonId);
        const row = yield* visitor.one(RescheduleRow, (k) =>
          k
            .selectFrom("app_public.lessons as l")
            .innerJoin("app_public.student_rates as sr", (join) =>
              join
                .onRef("sr.student_id", "=", "l.student_id")
                .onRef("sr.location_type", "=", "l.location_type"),
            )
            .select([
              "l.id",
              "l.scheduled_at",
              "l.status",
              "l.duration_minutes",
              "sr.billing_model",
              sql<number>`app_public.lesson_price_cents(sr.rate_cents, sr.lesson_duration_minutes, l.duration_minutes)`.as(
                "price_cents",
              ),
            ])
            .where("l.id", "=", values.lessonId)
            .where("l.student_id", "=", values.studentId)
            // Locks the lesson only: a student cannot update a rate row, and FOR UPDATE on it
            // would hide the whole row from them under row security.
            .forUpdate("l"),
        );
        if (
          row.status !== "scheduled" ||
          row.scheduled_at.getTime() !== oldStart.getTime() ||
          row.duration_minutes !== found.duration_minutes
        ) {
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
            priceCents: row.price_cents,
            heldDepositCents: heldDeposit?.amount_cents ?? null,
            settings,
            now,
          });
          // Inside the cancellation window a reschedule is a late cancel: the teacher keeps the
          // deposit and the new time takes a new one. A new deposit is a payment, which a
          // reschedule does not collect, so the student cancels and books the new time instead.
          if (policy.deposit_outcome === "captured") {
            return yield* new Conflict({
              message:
                "This lesson is inside the cancellation window, so it cannot be moved. Cancel it (the teacher keeps the deposit) and book a new time.",
              reason: "related_data",
            });
          }
          // Otherwise the held deposit stays with this lesson, which keeps its id: it moves with it.
        }
        if (!free) {
          return yield* new Conflict({
            message: "The new lesson time overlaps another lesson or a held booking",
            reason: "related_data",
          });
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

      /** The places the student can book, each with what every bookable length costs there. */
      bookingOptions: Effect.fn("Lessons.bookingOptions")(function* (studentId: string) {
        return yield* visitor.all(BookingOptionRow, (k) => bookingOptionsQuery(k, studentId));
      }),

      /**
       * Books a slot for a student. A pay-per-lesson rate needs a deposit: when the payer's account
       * credit covers it, the credit pays it and the lesson is booked at once (Booked); otherwise
       * the slot is held (Held) until Stripe confirms the payment and the webhook writes the
       * lesson. Any other rate books the lesson at once. The slot check locks booking for the
       * transaction, so a concurrent booking of an overlapping slot waits and then sees this one.
       */
      bookLesson: Effect.fn("Lessons.bookLesson")(function* (values: {
        userId: string;
        scheduledAt: Date;
        durationMinutes: number;
        locationType: LocationType;
      }) {
        const rate = yield* visitor.maybe(BookingRateRow, (k) =>
          k
            .selectFrom(bookingRates(values.userId))
            .select(["rate.billing_model"])
            .where("rate.location_type", "=", values.locationType),
        );
        if (Option.isNone(rate)) {
          return yield* new NotFound({
            message: "No rate configured for this location type. Please contact your teacher.",
          });
        }

        if (!(yield* slotIsFree(values.scheduledAt, values.durationMinutes, null))) {
          return yield* new Denied({
            message: "This time slot is no longer available",
          });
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
          const paidFromCredit = yield* visitor.one(CreditBookingRow, (k) =>
            k.selectNoFrom(
              sql<string | null>`app_public.book_hold_with_credit(${hold.id})`.as("lesson_id"),
            ),
          );
          if (paidFromCredit.lesson_id === null) {
            return { _tag: "Held", hold } as const;
          }
          const { lesson_id } = paidFromCredit;
          const lesson = yield* visitor.one(MyLessonRow, (k) =>
            k.selectFrom("app_public.lessons").select(myLessonColumns).where("id", "=", lesson_id),
          );
          return { _tag: "Booked", lesson } as const;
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
      myHolds: Effect.fn("Lessons.myHolds")(function* () {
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
      myHoldSession: Effect.fn("Lessons.myHoldSession")(function* (holdId: string) {
        const hold = yield* visitor.maybe(HoldSessionRow, (k) =>
          k
            .selectFrom("app_public.booking_holds")
            .select(["checkout_session_id"])
            .where("id", "=", holdId)
            .where("booked_by", "=", sql<string>`app_public.current_user_id()`),
        );
        if (Option.isNone(hold)) {
          return yield* new NotFound({
            message: "This held slot has already been released",
          });
        }
        return Option.fromNullishOr(hold.value.checkout_session_id);
      }),

      /** Records the Checkout Session Stripe created for a hold. */
      attachCheckout: Effect.fn("Lessons.attachCheckout")(function* (values: {
        holdId: string;
        sessionId: string;
        url: string;
      }) {
        yield* visitor.exec((k) =>
          k
            .updateTable("app_public.booking_holds")
            .set({
              checkout_session_id: values.sessionId,
              checkout_url: values.url,
            })
            .where("id", "=", values.holdId),
        );
      }),

      /**
       * Removes a hold the caller booked, so its slot frees at once: one whose Checkout Session
       * could not be created, or one the payer released after expiring its session.
       */
      releaseHold: Effect.fn("Lessons.releaseHold")(function* (holdId: string) {
        yield* visitor.exec((k) =>
          k.deleteFrom("app_public.booking_holds").where("id", "=", holdId),
        );
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(LessonPolicy.layer));
}
