import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { Admin, Csrf, Session } from "./guards.js";
import { Schema as S } from "effect";
import {
  CancellationPolicySettings,
  Lesson,
  BillingModel,
  LessonCancellationPolicy,
  LessonLength,
  LessonNote,
  LessonStatus,
  LocationType,
  TimeSlot,
  WorkingHours,
  SuccessResponse,
} from "../schemas.js";
import { params, PaginationQuery } from "./fields.js";
import { isCalendarDate } from "../dateRanges.js";

const MyLessonsQuery = S.Struct({
  limit: S.optional(S.FiniteFromString),
  offset: S.optional(S.FiniteFromString),
  status: S.optional(LessonStatus),
  from: S.optional(S.String),
  to: S.optional(S.String),
});

/** Bounded, because anyone may ask and each day and each short length is more work. The date must
 * name a real day, and the days a whole number, so the calendar read covers what is offered. */
export const AvailableSlotsQuery = S.Struct({
  date: S.String.check(
    S.makeFilter((date: string) =>
      isCalendarDate(date) ? undefined : "must be a real calendar date (YYYY-MM-DD)",
    ),
  ),
  days: S.optional(
    S.FiniteFromString.pipe(S.check(S.isInt()), S.check(S.isBetween({ minimum: 1, maximum: 31 }))),
  ),
  duration: S.optional(
    S.FiniteFromString.pipe(S.check(S.isInt()), S.check(S.isBetween({ minimum: 30, maximum: 90 }))),
  ),
});

export const AvailableSlots = S.Union([
  S.TaggedStruct("CalendarNotConnected", {}),
  S.TaggedStruct("Slots", { slots: S.Array(TimeSlot) }),
]);
export type AvailableSlots = S.Schema.Type<typeof AvailableSlots>;

/** A booked lesson, or the Stripe Checkout page where the deposit that confirms it is paid. */
export const BookingResult = S.Union([
  S.TaggedStruct("Booked", { lesson: Lesson }),
  S.TaggedStruct("PayDeposit", { checkout_url: S.String }),
]);
export type BookingResult = S.Schema.Type<typeof BookingResult>;

/** A slot the caller booked that waits for its deposit, and the Checkout page that pays it. */
export const BookingHold = S.Struct({
  id: S.String,
  scheduled_at: S.DateFromString,
  duration_minutes: S.Finite,
  expires_at: S.DateFromString,
  checkout_url: S.NullOr(S.String),
});
export type BookingHold = S.Schema.Type<typeof BookingHold>;

/**
 * A place the student has a rate for, and what each length adds to the payer's bills there: for a
 * pay-per-lesson rate the lesson's price, for a monthly plan the price of the minutes over the
 * plan's length (0 within it).
 */
export const BookingOption = S.Struct({
  location_type: LocationType,
  billing_model: BillingModel,
  lengths: S.Array(S.Struct({ minutes: LessonLength, price_cents: S.Finite })),
  /**
   * Mileage a lesson here adds to the payer's bill: 0 away from the student's home, null at home
   * while the student's miles are not known (booking a home visit is refused until they are).
   */
  mileage_cents: S.NullOr(S.Finite),
});
export type BookingOption = S.Schema.Type<typeof BookingOption>;

const BookingOptionsQuery = S.Struct({ student_id: S.optional(S.String) });

const BookLessonPayload = S.Struct({
  scheduled_at: S.DateFromString,
  duration_minutes: LessonLength,
  location_type: LocationType,
  student_id: S.optional(S.String),
});

const CreateLessonPayload = S.Struct({
  student_id: S.String,
  scheduled_at: S.DateFromString,
  duration_minutes: S.Finite,
  location_type: LocationType,
});

const UpdateLessonPayload = S.Struct({
  scheduled_at: S.optional(S.DateFromString),
  duration_minutes: S.optional(S.Finite),
  location_type: S.optional(LocationType),
}).pipe(S.check(S.isMinProperties(1)));

const AdminLessonsQuery = S.Struct({
  limit: S.optional(S.FiniteFromString),
  offset: S.optional(S.FiniteFromString),
  student_id: S.optional(S.String),
  status: S.optional(LessonStatus),
  from: S.optional(S.String),
  to: S.optional(S.String),
});

const SaveLessonNotePayload = S.Struct({
  topics_covered: S.optional(S.String),
  homework: S.optional(S.String),
  progress_observations: S.optional(S.String),
  notes: S.optional(S.String),
  material_ids: S.optional(S.Array(S.String)),
  draft: S.optional(S.Boolean),
});

export const CancelLessonPayload = S.Struct({
  reason: S.optional(S.String.pipe(S.check(S.isMaxLength(1000)))),
});

/**
 * Staff cancel a lesson. A lesson with a held deposit needs `deposit`: refund it to the card that
 * paid it, or give the payer account credit.
 */
export const StaffCancelLessonPayload = S.Struct({
  reason: S.optional(S.String.pipe(S.check(S.isMaxLength(1000)))),
  deposit: S.optional(S.Literals(["card", "credit"])),
});

/** The held deposit a staff cancel would return; null when the lesson holds none. */
export const LessonDepositResponse = S.Struct({
  deposit: S.NullOr(
    S.Struct({
      amount_cents: S.Finite,
      /** False for a deposit with no Stripe payment behind it, which only credit can return. */
      paid_by_card: S.Boolean,
    }),
  ),
});

export const RescheduleLessonPayload = S.Struct({
  scheduled_at: S.DateFromString,
});

export const SaveCancellationPolicySettingsPayload = S.Struct({
  cancellation_window_hours: S.Finite.pipe(S.check(S.isBetween({ minimum: 0, maximum: 720 }))),
  late_cancel_charge_percent: S.Finite.pipe(S.check(S.isBetween({ minimum: 0, maximum: 100 }))),
});

export const lessonsGroup = HttpApiGroup.make("lessons")
  .add(
    HttpApiEndpoint.get("myLessons", "/my-lessons", {
      query: MyLessonsQuery,
      success: S.Array(Lesson),
    }),
  )
  .add(
    HttpApiEndpoint.get("myLessonCancellationPolicy", "/my-lessons/:id/cancellation-policy", {
      params: params("id"),
      success: LessonCancellationPolicy,
    }),
  )
  .add(
    HttpApiEndpoint.post("cancelMyLesson", "/my-lessons/:id/cancel", {
      params: params("id"),
      payload: CancelLessonPayload,
      success: Lesson,
    }).middleware(Csrf),
  )
  .add(
    HttpApiEndpoint.post("rescheduleMyLesson", "/my-lessons/:id/reschedule", {
      params: params("id"),
      payload: RescheduleLessonPayload,
      success: Lesson,
    }).middleware(Csrf),
  )
  .add(
    HttpApiEndpoint.get("myLessonNotesList", "/my-lesson-notes", {
      query: PaginationQuery,
      success: S.Array(LessonNote),
    }),
  )
  .add(
    HttpApiEndpoint.get("bookingOptions", "/my-lessons/booking-options", {
      query: BookingOptionsQuery,
      success: S.Array(BookingOption),
    }),
  )
  .add(
    HttpApiEndpoint.post("bookLesson", "/my-lessons/book", {
      payload: BookLessonPayload,
      success: BookingResult,
    }).middleware(Csrf),
  )
  .add(
    HttpApiEndpoint.get("myBookingHolds", "/my-lessons/holds", {
      success: S.Array(BookingHold),
    }),
  )
  .add(
    HttpApiEndpoint.post("releaseBookingHold", "/my-lessons/holds/:id/release", {
      params: params("id"),
    }).middleware(Csrf),
  )
  .middleware(Session)
  .prefix("/api");

export const lessonsAdminGroup = HttpApiGroup.make("lessonsAdmin")
  .add(
    HttpApiEndpoint.post("createLesson", "/lessons", {
      payload: CreateLessonPayload,
      success: Lesson,
    }),
  )
  .add(
    HttpApiEndpoint.patch("updateLesson", "/lessons/:id", {
      params: params("id"),
      payload: UpdateLessonPayload,
      success: Lesson,
    }),
  )
  .add(
    HttpApiEndpoint.get("lessons", "/lessons", {
      query: AdminLessonsQuery,
      success: S.Array(Lesson),
    }),
  )
  .add(
    HttpApiEndpoint.post("cancelLesson", "/lessons/:id/cancel", {
      params: params("id"),
      payload: StaffCancelLessonPayload,
      success: Lesson,
    }),
  )
  .add(
    HttpApiEndpoint.get("lessonDeposit", "/lessons/:id/deposit", {
      params: params("id"),
      success: LessonDepositResponse,
    }),
  )
  .add(
    HttpApiEndpoint.post("completeLesson", "/lessons/:id/complete", {
      params: params("id"),
      success: Lesson,
    }),
  )
  .add(
    HttpApiEndpoint.delete("deleteLesson", "/lessons/:id", {
      params: params("id"),
      success: SuccessResponse,
    }),
  )
  .add(
    HttpApiEndpoint.post("saveLessonNote", "/lessons/:id/notes", {
      params: params("id"),
      payload: SaveLessonNotePayload,
      success: LessonNote,
    }),
  )
  .add(
    HttpApiEndpoint.get("lessonNote", "/lessons/:id/notes", {
      params: params("id"),
      success: LessonNote,
    }),
  )
  .add(
    HttpApiEndpoint.patch("publishLessonNote", "/lessons/:id/notes/publish", {
      params: params("id"),
      success: LessonNote,
    }),
  )
  .add(
    HttpApiEndpoint.get("workingHours", "/working-hours", {
      success: WorkingHours,
    }),
  )
  .add(
    HttpApiEndpoint.get("cancellationPolicySettings", "/cancellation-policy", {
      success: CancellationPolicySettings,
    }),
  )
  .add(
    HttpApiEndpoint.post("saveCancellationPolicySettings", "/cancellation-policy", {
      payload: SaveCancellationPolicySettingsPayload,
      success: CancellationPolicySettings,
    }),
  )
  .add(
    HttpApiEndpoint.post("saveWorkingHours", "/working-hours", {
      payload: WorkingHours,
      success: SuccessResponse,
    }),
  )
  .middleware(Csrf)
  .middleware(Admin)
  .middleware(Session)
  .prefix("/api/admin");
