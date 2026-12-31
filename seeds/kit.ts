/** What every part of the seed data is built from: rows, random choices and the studio's clock. */
import { DateTime, Effect, Random } from "effect";
import { sql, type Compilable, type InsertObject, type Kysely } from "kysely";
import type { DB } from "../generated/db.js";

/** The tables the seed writes, parents before the rows that name them. */
export const tableOrder = [
  "app_private.admin_settings",
  "app_public.users",
  "app_public.user_emails",
  "app_public.user_authentications",
  "app_public.families",
  "app_public.family_memberships",
  "app_public.family_invitations",
  "app_public.student_profiles",
  "app_public.student_instruments",
  "app_public.home_addresses",
  "app_public.courses",
  "app_public.modules",
  "app_public.materials",
  "app_public.module_materials",
  "app_public.student_materials",
  "app_public.enrollments",
  "app_public.assignment_notes",
  "app_public.assignment_progress",
  "app_public.assignment_reviews",
  "app_public.practice_logs",
  "app_public.practice_takes",
  "app_public.student_rates",
  "app_public.recurring_schedules",
  "app_public.lessons",
  "app_public.lesson_notes",
  "app_public.lesson_deposits",
  "app_public.booking_holds",
  "app_public.monthly_payments",
  "app_public.tax_rates",
  "app_public.tax_exemptions",
  "app_public.discounts",
  "app_public.bills",
  "app_public.bill_line_items",
  "app_public.bill_adjustments",
  "app_public.bill_notifications",
  "app_public.monthly_billing_runs",
  "app_public.payments",
  "app_public.payment_allocations",
  "app_public.refunds",
  "app_public.credits",
  "app_public.credit_applications",
  "app_public.credit_deposit_spends",
  "app_public.subscriptions",
  "app_public.lifetime_passes",
  "app_public.messages",
  "app_public.notice_opt_outs",
  "app_public.testimonials",
  "app_public.contact_submissions",
  "app_public.beta_applications",
] as const satisfies ReadonlyArray<keyof DB>;

export type SeedTable = (typeof tableOrder)[number];

export interface Row {
  readonly table: SeedTable;
  readonly values: object;
  readonly insert: (k: Kysely<DB>) => Compilable<unknown>;
}

export const row = <T extends SeedTable>(table: T, values: InsertObject<DB, T>): Row => ({
  table,
  values,
  insert: (k) => k.insertInto(table).values(values),
});

/** The transaction's time: a trigger stamps `created_at` with it, so no bill is issued earlier. */
export const now = sql<Date>`now()`;

export const uuid = Effect.gen(function* () {
  const hex = (yield* Effect.forEach(Array.from({ length: 32 }), () =>
    Random.nextIntBetween(0, 15),
  ))
    .map((digit) => digit.toString(16))
    .join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20)}`;
});

const timeZone = "America/Chicago";

/** Dates relative to today at the studio, so lessons are always partly past and partly ahead. */
export const studioCalendar = Effect.gen(function* () {
  const current = DateTime.setZoneNamedUnsafe(yield* DateTime.now, timeZone);
  const day = (offset: number) => DateTime.add(current, { days: offset });
  const { weekDay } = DateTime.toParts(current);
  return {
    /** The date `offset` days from today, as YYYY-MM-DD. */
    date: (offset: number) => DateTime.formatIsoDate(day(offset)),
    /** The first day of the month `offset` months from this one. */
    month: (offset: number) =>
      `${DateTime.formatIsoDate(DateTime.add(current, { months: offset })).slice(0, 7)}-01`,
    /** The instant `hour`:00 studio time, `offset` days from today. */
    at: (offset: number, hour: number) =>
      DateTime.toDateUtc(
        DateTime.setParts(day(offset), { hour, minute: 0, second: 0, millisecond: 0 }),
      ),
    /** Days from today to this week's ISO weekday (1 is Monday). */
    daysToWeekday: (isoWeekday: number) => isoWeekday - (weekDay === 0 ? 7 : weekDay),
    timeZone,
  };
});

export type StudioCalendar = Effect.Success<typeof studioCalendar>;
