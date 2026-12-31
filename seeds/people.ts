/** Accounts, and what one student does: courses, practice, lessons. */
import { Effect, Random } from "effect";
import { row, uuid, type Row, type StudioCalendar } from "./kit.js";
import type { Studio } from "./studio.js";
import * as words from "./words.js";

export interface Context {
  readonly unit: number;
  readonly calendar: StudioCalendar;
  readonly studio: Studio;
}

export const person = Effect.fn("Seeds.person")(function* (
  context: Context,
  input: {
    /** With the unit number, the username: `parent_1`. */
    persona: string;
    role: "student" | "parent" | null;
    /** An account that signed up with Google and has no password. */
    google?: boolean;
    onboarded?: boolean;
    verified?: boolean;
  },
) {
  const id = yield* uuid;
  const username = `${input.persona}_${context.unit}`;
  const email = `${username}@example.com`;
  const name = `${yield* Random.choice(words.givenNames)} ${yield* Random.choice(words.familyNames)}`;
  const verified = input.verified ?? true;
  const rows: Array<Row> = [
    row("app_public.users", {
      id,
      username,
      name,
      role: input.role,
      bio: input.persona === "adult" ? "Took up music again after twenty years. ".repeat(20) : null,
      onboarded_at: (input.onboarded ?? true) ? context.calendar.at(-120, 12) : null,
    }),
    row("app_public.user_emails", {
      user_id: id,
      email,
      is_verified: verified,
      is_primary: verified,
    }),
  ];
  if (input.google) {
    rows.push(
      row("app_public.user_authentications", {
        user_id: id,
        service: "google",
        identifier: `seed-${id}`,
      }),
    );
  }
  return { id, username, email, name, rows, passwordUserIds: input.google ? [] : [id] };
});

/** What a student has beyond the account: a profile, a course, assignments and practice. */
export const studentLife = Effect.fn("Seeds.studentLife")(function* (
  context: Context,
  studentId: string,
  instrument: "drums" | "guitar" | "piano",
) {
  const { calendar, studio } = context;
  const index = { drums: 0, guitar: 1, piano: 2 }[instrument];
  const course = studio.courses[(context.unit - 1) * 3 + index];
  const [score, sheet] = course.materials;
  const rows: Array<Row> = [
    row("app_public.student_profiles", {
      user_id: studentId,
      background: `Wants to play ${instrument} with friends.`,
    }),
    row("app_public.student_instruments", {
      user_id: studentId,
      instrument,
      experience: yield* Random.choice(["none", "under_1_year", "1_to_3_years"] as const),
    }),
    row("app_public.student_instruments", {
      user_id: studentId,
      instrument: "other",
      other_instrument: "Ukulele",
      experience: "over_10_years",
    }),
    row("app_public.enrollments", { student_id: studentId, course_id: course.id }),
    row("app_public.student_materials", {
      student_id: studentId,
      material_id: score.id,
      assigned_track_index: score.tracks - 1,
    }),
    row("app_public.student_materials", { student_id: studentId, material_id: sheet.id }),
    row("app_public.assignment_notes", {
      student_id: studentId,
      material_id: score.id,
      body: "Bar 9 is the hard one.",
    }),
    row("app_public.assignment_progress", {
      student_id: studentId,
      material_id: score.id,
      listened_seconds: yield* Random.nextIntBetween(0, 3600),
      last_played_at: calendar.at(-1, 18),
    }),
    row("app_public.assignment_reviews", {
      student_id: studentId,
      material_id: score.id,
      stars: yield* Random.nextIntBetween(1, 5),
      listened_seconds: 240,
    }),
  ];
  for (let daysAgo = 1; daysAgo <= 20; daysAgo += 2) {
    rows.push(
      row("app_public.practice_logs", {
        student_id: studentId,
        material_id: score.id,
        duration_minutes: yield* Random.nextIntBetween(5, 60),
        rating: daysAgo % 6 === 1 ? null : yield* Random.nextIntBetween(1, 5),
        logged_at: calendar.at(-daysAgo, 17),
      }),
      row("app_public.practice_takes", {
        student_id: studentId,
        material_id: score.id,
        taken_at: calendar.at(-daysAgo, 17),
        bpm: 110 - daysAgo,
        subdivision: 2,
        notes_heard: yield* Random.nextIntBetween(0, 128),
        on_time_pct: yield* Random.nextIntBetween(30, 100),
        mean_offset_ms: yield* Random.nextIntBetween(-40, 40),
        spread_ms: yield* Random.nextIntBetween(5, 60),
      }),
    );
  }
  return rows;
});

/**
 * A student's weekly hour. Slots run Monday to Saturday, 10:00 to 18:00; a studio with more than
 * 54 weekly students shares hours.
 */
export const weeklySlot = (context: Context, seat: number) => {
  const slot = ((context.unit - 1) * 6 + seat) % 54;
  return { isoWeekday: (slot % 6) + 1, hour: 10 + Math.floor(slot / 6) };
};

export interface LessonPlan {
  readonly studentId: string;
  readonly seat: number;
  readonly location: "studio" | "online" | "in_person_teacher_travels";
  readonly minutes: 30 | 60;
  readonly rateCents: number;
  readonly billing: "single_booking" | "monthly_prepaid";
}

/**
 * A rate, a weekly schedule, and its lessons from eight weeks ago to three weeks ahead. The past
 * ones are completed with a note, except the outcomes named in `missed`.
 */
export const weeklyLessons = Effect.fn("Seeds.weeklyLessons")(function* (
  context: Context,
  plan: LessonPlan,
  missed: ReadonlyArray<"cancelled" | "no_show"> = [],
) {
  const { calendar, studio } = context;
  const { isoWeekday, hour } = weeklySlot(context, plan.seat);
  const rateId = yield* uuid;
  const scheduleId = yield* uuid;
  const today = calendar.daysToWeekday(isoWeekday);
  const rows: Array<Row> = [
    row("app_public.student_rates", {
      id: rateId,
      student_id: plan.studentId,
      rate_cents: plan.rateCents,
      lesson_duration_minutes: plan.minutes,
      location_type: plan.location,
      billing_model: plan.billing,
      notes: "Agreed at the first lesson.",
    }),
    row("app_public.recurring_schedules", {
      id: scheduleId,
      student_rate_id: rateId,
      day_of_week: isoWeekday,
      local_start_time: `${hour}:00`,
      timezone: calendar.timeZone,
      starts_on: calendar.date(today - 56),
    }),
  ];
  const completed: Array<{ id: string; date: string }> = [];
  const upcoming: Array<string> = [];
  let pastCount = 0;
  for (let week = -8; week <= 3; week++) {
    const offset = today + week * 7;
    const id = yield* uuid;
    const past = offset < 0;
    const status = past ? (missed.at(pastCount++) ?? "completed") : "scheduled";
    rows.push(
      row("app_public.lessons", {
        id,
        student_id: plan.studentId,
        scheduled_at: calendar.at(offset, hour),
        duration_minutes: plan.minutes,
        location_type: plan.location,
        status,
        recurring_schedule_id: scheduleId,
        recurrence_date: calendar.date(offset),
        completed_at: status === "completed" ? calendar.at(offset, hour + 1) : null,
        cancelled_at: status === "cancelled" ? calendar.at(offset - 1, hour) : null,
        cancellation_reason: status === "cancelled" ? "Stomach bug 🤒" : null,
        cancellation_fee_cents: status === "cancelled" ? 1500 : 0,
      }),
    );
    if (status === "completed") {
      completed.push({ id, date: calendar.date(offset) });
      rows.push(
        row("app_public.lesson_notes", {
          lesson_id: id,
          topics_covered: yield* Random.choice(words.topics),
          homework: yield* Random.choice(words.homework),
          progress_observations: week % 3 === 0 ? null : "Steadier than last week.",
          notes: week % 4 === 0 ? "Long note. ".repeat(300) : null,
          material_ids: [studio.courses[0].materials[0].id],
          // The newest note is still being written.
          draft: offset >= -7,
        }),
      );
    }
    if (status === "scheduled") upcoming.push(id);
  }
  return { rows, completed, upcoming };
});

/** A short thread with the teacher, the last message unread. */
export const conversation = Effect.fn("Seeds.conversation")(function* (
  context: Context,
  userId: string,
) {
  const teacher = context.studio.teacherId;
  return yield* Effect.forEach([0, 1, 2, 3], (turn) =>
    Effect.map(Random.choice(words.chat), (body) =>
      row("app_public.messages", {
        sender_id: turn % 2 === 0 ? userId : teacher,
        recipient_id: turn % 2 === 0 ? teacher : userId,
        body,
        is_read: turn < 3,
        created_at: context.calendar.at(turn - 4, 9 + turn),
      }),
    ),
  );
});
