import { sql } from "kysely";
import type { Kysely } from "kysely";
import { Schema, Effect, Option, Context, Layer } from "effect";
import type { ColumnType, Generated } from "kysely";
import { ownerDb, visitorDb } from "@danielfgray/stompbox/visitor";
import { BillingModel, LocationType, PaymentGenerationStatus } from "../../shared/schemas.js";
import { Conflict, NotFound } from "@danielfgray/stompbox/http";
import { Denied } from "../../shared/api/errors.js";

type Timestamp = ColumnType<Date, Date | string, Date | string>;

interface RecurringSchedulesTable {
  id: Generated<string>;
  student_rate_id: string;
  day_of_week: number;
  local_start_time: string;
  timezone: string;
  starts_on: string;
  ends_on: string | null;
  active: Generated<boolean>;
}

interface MonthlyPaymentsTable {
  id: Generated<string>;
  student_id: string;
  billing_month: string;
  amount_cents: number;
  paid_at: Timestamp;
  notes: string | null;
  generation_status: PaymentGenerationStatus;
  generation_error: string | null;
  generated_at: Timestamp | null;
}

type RecurringDB = Omit<DB, "app_public.recurring_schedules" | "app_public.monthly_payments"> & {
  "app_public.recurring_schedules": RecurringSchedulesTable;
  "app_public.monthly_payments": MonthlyPaymentsTable;
};

/** This file's visitor queries reach app_public only; the custom table types stay. */
type RecurringPublicDB = PublicTables<RecurringDB>;

import type { DB } from "../../generated/db.js";
import type { PublicTables } from "../visitor.js";
import { actAs } from "./lessonNotices.js";

export interface SaveRecurringScheduleInput {
  id?: string;
  studentRateId: string;
  dayOfWeek: number;
  localStartTime: string;
  timezone: string;
  startsOn: string;
  endsOn: string | null;
  active: boolean;
}

export interface RecordMonthlyPaymentInput {
  studentId: string;
  billingMonth: string;
  amountCents: number;
  paidAt: Date;
  notes: string | null;
}

const scheduleColumns = [
  "rs.id",
  "rs.student_rate_id",
  "sr.student_id",
  "rs.day_of_week",
  "rs.local_start_time",
  "rs.timezone",
  "rs.starts_on",
  "rs.ends_on",
  "rs.active",
] as const;

const paymentColumns = [
  "id",
  "student_id",
  "billing_month",
  "amount_cents",
  "paid_at",
  "notes",
  "generation_status",
  "generation_error",
  "generated_at",
] as const;

export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function isFirstOfMonth(value: string): boolean {
  return isIsoDate(value) && value.endsWith("-01");
}

export function validateRecurringSchedule(input: SaveRecurringScheduleInput): string[] {
  const errors: string[] = [];
  if (!Number.isInteger(input.dayOfWeek) || input.dayOfWeek < 1 || input.dayOfWeek > 7) {
    errors.push("day_of_week must be an ISO weekday from 1 through 7");
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(input.localStartTime)) {
    errors.push("local_start_time must be HH:mm or HH:mm:ss");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: input.timezone });
  } catch {
    errors.push("timezone must be a valid IANA time zone");
  }
  if (!isIsoDate(input.startsOn)) {
    errors.push("starts_on must be a valid ISO date");
  }
  if (input.endsOn !== null && !isIsoDate(input.endsOn)) {
    errors.push("ends_on must be a valid ISO date");
  } else if (input.endsOn !== null && input.endsOn < input.startsOn) {
    errors.push("ends_on must not be before starts_on");
  }
  return errors;
}

/** This file's owner queries (the generation job); row security does not limit the owner. */
const owner = ownerDb<RecurringDB>();

/**
 * This file's visitor queries, on the transaction `withAuthContext` provides:
 * every request method here runs inside one request's transaction, and row
 * security limits what it reads.
 */
const visitor = visitorDb<RecurringPublicDB>();

export class RecurringSchedule extends Context.Service<RecurringSchedule>()(
  "dfg-rocks/recurringSchedule",
  {
    make: Effect.succeed({
      generatePrepaidPeriod: Effect.fn("RecurringSchedule.generatePrepaidPeriod")(function* (
        job: typeof PrepaidPeriod.Type,
      ) {
        const generate = Effect.gen(function* () {
          if (job.actorId) yield* actAs(job.actorId);
          const payment = yield* owner.maybe(
            PaymentLock,
            (k) =>
              k
                .selectFrom("app_public.monthly_payments")
                .select(["id", "generation_status"])
                .where("student_id", "=", job.studentId)
                .where("billing_month", "=", job.billingMonth)
                .forUpdate(),
          );
          if (Option.isSome(payment) && payment.value.generation_status === "generated") return;
          if (Option.isSome(payment))
            yield* owner.exec((k) =>
              k
                .updateTable("app_public.monthly_payments")
                .set({
                  generation_status: "processing",
                  generation_error: null,
                  generated_at: null,
                })
                .where("id", "=", payment.value.id),
            );
          const schedules = yield* owner.all(
            ScheduleForGeneration,
            (k) =>
              k
                .selectFrom("app_public.recurring_schedules as schedule")
                .innerJoin("app_public.student_rates as rate", "rate.id", "schedule.student_rate_id")
                .select([
                  "schedule.id",
                  "schedule.day_of_week",
                  "schedule.local_start_time",
                  "schedule.timezone",
                  "schedule.starts_on",
                  "schedule.ends_on",
                  "rate.student_id",
                  "rate.lesson_duration_minutes",
                  "rate.location_type",
                ])
                .where("rate.student_id", "=", job.studentId)
                .where("rate.billing_model", "=", "monthly_prepaid")
                .where("schedule.active", "=", true)
                .where(
                  "schedule.starts_on",
                  "<",
                  sql<string>`(${job.billingMonth}::date + interval '1 month')::date`,
                )
                .where((eb) =>
                  eb.or([
                    eb("schedule.ends_on", "is", null),
                    eb("schedule.ends_on", ">=", job.billingMonth),
                  ]),
                )
                .orderBy("schedule.id")
                .forUpdate(["schedule", "rate"]),
          );
          yield* Effect.forEach(
            schedules,
            (schedule) =>
              Effect.gen(function* () {
                const dates = (k: Kysely<RecurringDB>) =>
                  k
                    .selectFrom(
                      sql<{
                        occurrence_date: string;
                      }>`generate_series(greatest(${job.billingMonth}::date, ${schedule.starts_on}::date), least((${job.billingMonth}::date + interval '1 month - 1 day')::date, coalesce(${schedule.ends_on}::date, (${job.billingMonth}::date + interval '1 month - 1 day')::date)), interval '1 day')`.as(
                        "occurrence_date",
                      ),
                    )
                    .select(sql<string>`occurrence_date::date`.as("recurrence_date"))
                    .where(
                      sql<number>`extract(isodow from occurrence_date)::smallint`,
                      "=",
                      schedule.day_of_week,
                    );
                yield* owner.exec((k) =>
                  k
                    .with("occurrences", () => dates(k))
                    .insertInto("app_public.lessons")
                    .columns([
                      "student_id",
                      "scheduled_at",
                      "duration_minutes",
                      "location_type",
                      "recurring_schedule_id",
                      "recurrence_date",
                    ])
                    .expression((eb) =>
                      eb
                        .selectFrom("occurrences as candidate")
                        .select([
                          eb.val(schedule.student_id).as("student_id"),
                          sql<Date>`(candidate.recurrence_date + ${schedule.local_start_time}::time) at time zone ${schedule.timezone}`.as(
                            "scheduled_at",
                          ),
                          eb.val(schedule.lesson_duration_minutes).as("duration_minutes"),
                          eb.val(schedule.location_type).as("location_type"),
                          eb.val(schedule.id).as("recurring_schedule_id"),
                          "candidate.recurrence_date",
                        ])
                        .where(({ not, exists, selectFrom }) =>
                          not(
                            exists(
                              selectFrom("app_public.lessons as existing")
                                .select("existing.id")
                                .where("existing.status", "=", "scheduled")
                                .where(
                                  "existing.scheduled_at",
                                  "<",
                                  sql<Date>`((candidate.recurrence_date + ${schedule.local_start_time}::time) at time zone ${schedule.timezone}) + (${schedule.lesson_duration_minutes} * interval '1 minute')`,
                                )
                                .where(
                                  sql<Date>`existing.scheduled_at + (existing.duration_minutes * interval '1 minute')`,
                                  ">",
                                  sql<Date>`(candidate.recurrence_date + ${schedule.local_start_time}::time) at time zone ${schedule.timezone}`,
                                )
                                .where((eb) =>
                                  eb.not(
                                    eb.and([
                                      eb("existing.recurring_schedule_id", "=", schedule.id),
                                      eb(
                                        "existing.recurrence_date",
                                        "=",
                                        eb.ref("candidate.recurrence_date"),
                                      ),
                                    ]),
                                  ),
                                ),
                            ),
                          ),
                        ),
                    )
                    .onConflict((oc) =>
                      oc.columns(["recurring_schedule_id", "recurrence_date"]).doNothing(),
                    ),
                );
              }),
            { discard: true },
          );
          if (Option.isSome(payment))
            yield* owner.exec((k) =>
              k
                .updateTable("app_public.monthly_payments")
                .set({
                  generation_status: "generated",
                  generation_error: null,
                  generated_at: sql`now()`,
                })
                .where("id", "=", payment.value.id),
            );
        });
        // The browser reads generation_error, so it gets fixed text. The error still fails the job,
        // and the worker logs it in full.
        yield* owner.withTransaction(generate).pipe(
          Effect.tapError(() =>
            owner.exec((k) =>
              k
                .updateTable("app_public.monthly_payments")
                .set({
                  generation_status: "failed",
                  generation_error: "Lessons were not created",
                  generated_at: null,
                })
                .where("student_id", "=", job.studentId)
                .where("billing_month", "=", job.billingMonth),
            ),
          ),
        );
      }),

      listSchedules: Effect.fn("RecurringSchedule.listSchedules")(function* (studentId: string) {
        return yield* visitor.all(
          ScheduleRow,
          (k) =>
            k
              .selectFrom("app_public.recurring_schedules as rs")
              .innerJoin("app_public.student_rates as sr", "sr.id", "rs.student_rate_id")
              .select(scheduleColumns)
              .where("sr.student_id", "=", studentId)
              .orderBy("rs.day_of_week")
              .orderBy("rs.local_start_time"),
        );
      }),

      saveSchedule: Effect.fn("RecurringSchedule.saveSchedule")(function* (values: {
        studentId: string;
        id?: string;
        schedule: Omit<SaveRecurringScheduleInput, "id">;
      }) {
        const { studentId } = values;
        const input: SaveRecurringScheduleInput = {
          ...values.schedule,
          id: values.id,
        };
        const validationErrors = validateRecurringSchedule(input);
        if (validationErrors.length > 0) {
          return yield* new Denied({ message: validationErrors.join("; ") });
        }
        const rate = yield* visitor.maybe(
          RateColumns,
          (k) =>
            k
              .selectFrom("app_public.student_rates")
              .select(["id", "billing_model"])
              .where("id", "=", input.studentRateId)
              .where("student_id", "=", studentId),
        );
        const studentRate = Option.getOrNull(rate);
        if (!studentRate) {
          return yield* new NotFound({ message: "Student rate not found" });
        }
        if (studentRate.billing_model !== "monthly_prepaid") {
          return yield* new Conflict({
            message: "Recurring schedules require a monthly prepaid rate",
            reason: "related_data",
          });
        }

        const scheduleValues = {
          student_rate_id: input.studentRateId,
          day_of_week: input.dayOfWeek,
          local_start_time: input.localStartTime,
          timezone: input.timezone,
          starts_on: input.startsOn,
          ends_on: input.endsOn,
          active: input.active,
        };
        let scheduleId = input.id;
        if (scheduleId !== undefined) {
          const id = scheduleId;
          const existing = yield* visitor.maybe(
            ScheduleIdColumns,
            (k) =>
              k
                .selectFrom("app_public.recurring_schedules as rs")
                .innerJoin("app_public.student_rates as sr", "sr.id", "rs.student_rate_id")
                .select("rs.id")
                .where("rs.id", "=", id)
                .where("sr.student_id", "=", studentId),
          );
          if (Option.isNone(existing)) {
            return yield* new NotFound({ message: "Recurring schedule not found" });
          }
          yield* visitor.exec((k) =>
            k
              .updateTable("app_public.recurring_schedules")
              .set(scheduleValues)
              .where("id", "=", id),
          );
        } else {
          const inserted = yield* visitor.one(
            ScheduleIdColumns,
            (k) =>
              k.insertInto("app_public.recurring_schedules").values(scheduleValues).returning("id"),
          );
          scheduleId = inserted.id;
        }
        return yield* visitor.one(
          ScheduleRow,
          (k) =>
            k
              .selectFrom("app_public.recurring_schedules as rs")
              .innerJoin("app_public.student_rates as sr", "sr.id", "rs.student_rate_id")
              .select(scheduleColumns)
              .where("rs.id", "=", scheduleId),
        );
      }),

      listPayments: Effect.fn("RecurringSchedule.listPayments")(function* (studentId: string) {
        return yield* visitor.all(
          PaymentRow,
          (k) =>
            k
              .selectFrom("app_public.monthly_payments")
              .select(paymentColumns)
              .where("student_id", "=", studentId)
              .orderBy("billing_month", "desc"),
        );
      }),

      listMonth: Effect.fn("RecurringSchedule.listMonth")(function* (billingMonth: string) {
        if (!isFirstOfMonth(billingMonth)) {
          return yield* new Denied({
            message: "month must be the first day of a month (YYYY-MM-01)",
          });
        }
        const rows = yield* visitor.all(
          MonthListRow,
          (k) =>
            k
              .selectFrom("app_public.users as u")
              .leftJoin("app_public.monthly_payments as mp", (join) =>
                join.onRef("mp.student_id", "=", "u.id").on("mp.billing_month", "=", billingMonth),
              )
              .select([
                "u.id as student_id",
                "u.name",
                "u.username",
                "mp.id",
                "mp.billing_month",
                "mp.amount_cents",
                "mp.paid_at",
                "mp.notes",
                "mp.generation_status",
                "mp.generation_error",
                "mp.generated_at",
              ])
              // A recorded payment keeps its student listed after the schedule ends.
              .where((eb) =>
                eb.or([
                  eb("u.id", "in", monthlyPrepaidStudents(k, billingMonth)),
                  eb("mp.id", "is not", null),
                ]),
              )
              .orderBy("u.name")
              .orderBy("u.username"),
        );
        return rows.map(({ student_id, name, username, ...mp }) => ({
          student_id,
          student_name: name ?? username,
          payment:
            mp.id === null ||
            mp.billing_month === null ||
            mp.amount_cents === null ||
            mp.paid_at === null ||
            mp.generation_status === null
              ? null
              : {
                  ...mp,
                  id: mp.id,
                  student_id,
                  billing_month: mp.billing_month,
                  amount_cents: mp.amount_cents,
                  paid_at: mp.paid_at,
                  generation_status: mp.generation_status,
                },
        }));
      }),

      recordPayment: Effect.fn("RecurringSchedule.recordPayment")(function* (
        input: RecordMonthlyPaymentInput,
      ) {
        if (!isFirstOfMonth(input.billingMonth)) {
          return yield* new Denied({
            message: "billing_month must be the first day of a month (YYYY-MM-01)",
          });
        }
        if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
          return yield* new Denied({ message: "amount_cents must be a positive integer" });
        }
        if (Number.isNaN(input.paidAt.getTime())) {
          return yield* new Denied({ message: "paid_at must be a valid timestamp" });
        }

        const eligible = yield* visitor.maybe(
          StudentIdRow,
          (k) =>
            monthlyPrepaidStudents(k, input.billingMonth)
              .where("sr.student_id", "=", input.studentId)
              .limit(1),
        );
        if (Option.isNone(eligible)) {
          return yield* new Conflict({
            message:
              "Student has no active monthly prepaid recurring schedule for this billing month",
            reason: "related_data",
          });
        }

        const inserted = yield* visitor.maybe(
          PaymentRow,
          (k) =>
            k
              .insertInto("app_public.monthly_payments")
              .values({
                student_id: input.studentId,
                billing_month: input.billingMonth,
                amount_cents: input.amountCents,
                paid_at: input.paidAt,
                notes: input.notes,
                generation_status: "pending",
                generation_error: null,
                generated_at: null,
              })
              .onConflict((oc) => oc.columns(["student_id", "billing_month"]).doNothing())
              .returning(paymentColumns),
        );

        let payment: typeof PaymentRow.Type;
        let shouldEnqueue = false;
        if (Option.isSome(inserted)) {
          payment = inserted.value;
          shouldEnqueue = true;
        } else {
          payment = yield* visitor.one(
            PaymentRow,
            (k) =>
              k
                .selectFrom("app_public.monthly_payments")
                .select(paymentColumns)
                .where("student_id", "=", input.studentId)
                .where("billing_month", "=", input.billingMonth)
                .forUpdate(),
          );
          if (
            payment.amount_cents !== input.amountCents ||
            payment.paid_at.getTime() !== input.paidAt.getTime() ||
            (payment.notes ?? null) !== input.notes
          ) {
            return yield* new Conflict({
              message: "A payment already exists for this month with different immutable details",
              reason: "already_exists",
            });
          }
          if (payment.generation_status === "failed") {
            payment = yield* visitor.one(
              PaymentRow,
              (k) =>
                k
                  .updateTable("app_public.monthly_payments")
                  .set({
                    generation_status: "pending",
                    generation_error: null,
                    generated_at: null,
                  })
                  .where("id", "=", payment.id)
                  .returning(paymentColumns),
            );
            shouldEnqueue = true;
          }
        }

        if (shouldEnqueue) {
          yield* visitor.exec((k) =>
            k.selectNoFrom((eb) =>
              eb
                .fn<unknown>("app_public.enqueue_prepaid_lesson_generation", [eb.val(payment.id)])
                .as("add_job"),
            ),
          );
        }
        return payment;
      }),
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}

/**
 * Students who owe a monthly prepaid payment for the billing month: those with an
 * active monthly prepaid schedule that overlaps the month. Recording a payment
 * and listing the month both use this rule, so the list never shows a student
 * whose payment the API would refuse.
 */
function monthlyPrepaidStudents(db: Kysely<RecurringPublicDB>, billingMonth: string) {
  const nextMonth = new Date(`${billingMonth}T00:00:00.000Z`);
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  const lastDay = new Date(nextMonth.getTime() - 86_400_000).toISOString().slice(0, 10);
  return db
    .selectFrom("app_public.recurring_schedules as rs")
    .innerJoin("app_public.student_rates as sr", "sr.id", "rs.student_rate_id")
    .select("sr.student_id")
    .where("sr.billing_model", "=", "monthly_prepaid")
    .where("rs.active", "=", true)
    .where("rs.starts_on", "<=", lastDay)
    .where((eb) => eb.or([eb("rs.ends_on", "is", null), eb("rs.ends_on", ">=", billingMonth)]));
}

export const PrepaidPeriod = Schema.Struct({
  studentId: Schema.NonEmptyString,
  billingMonth: Schema.NonEmptyString,
  /** The staff member who asked for the lessons; absent when the monthly billing job did. */
  actorId: Schema.optional(Schema.NullOr(Schema.String)),
});

const PaymentLock = Schema.Struct({
  id: Schema.String,
  generation_status: PaymentGenerationStatus,
});

const ScheduleForGeneration = Schema.Struct({
  id: Schema.String,
  day_of_week: Schema.Finite,
  local_start_time: Schema.String,
  timezone: Schema.String,
  starts_on: Schema.String,
  ends_on: Schema.NullOr(Schema.String),
  student_id: Schema.String,
  lesson_duration_minutes: Schema.Finite,
  location_type: LocationType,
});

const ScheduleRow = Schema.Struct({
  id: Schema.String,
  student_rate_id: Schema.String,
  student_id: Schema.String,
  day_of_week: Schema.Finite,
  local_start_time: Schema.String,
  timezone: Schema.String,
  starts_on: Schema.String,
  ends_on: Schema.NullOr(Schema.String),
  active: Schema.Boolean,
});

const RateColumns = Schema.Struct({
  id: Schema.String,
  billing_model: BillingModel,
});

const ScheduleIdColumns = Schema.Struct({
  id: Schema.String,
});

const StudentIdRow = Schema.Struct({
  student_id: Schema.String,
});

const PaymentRow = Schema.Struct({
  id: Schema.String,
  student_id: Schema.String,
  billing_month: Schema.String,
  amount_cents: Schema.Finite,
  paid_at: Schema.Date,
  notes: Schema.NullOr(Schema.String),
  generation_status: PaymentGenerationStatus,
  generation_error: Schema.NullOr(Schema.String),
  generated_at: Schema.NullOr(Schema.Date),
});

const MonthListRow = Schema.Struct({
  student_id: Schema.String,
  name: Schema.NullOr(Schema.String),
  username: Schema.String,
  id: Schema.NullOr(Schema.String),
  billing_month: Schema.NullOr(Schema.String),
  amount_cents: Schema.NullOr(Schema.Finite),
  paid_at: Schema.NullOr(Schema.Date),
  notes: Schema.NullOr(Schema.String),
  generation_status: Schema.NullOr(PaymentGenerationStatus),
  generation_error: Schema.NullOr(Schema.String),
  generated_at: Schema.NullOr(Schema.Date),
});
