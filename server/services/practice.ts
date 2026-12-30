import { Effect, Context, Layer, Option } from "effect";
import { ContactMethod } from "../../shared/contactOptions.js";
import { visitorDb } from "@danielfgray/stompbox/visitor";
import { NotFound } from "@danielfgray/stompbox/http";
import * as S from "effect/Schema";
import { sql } from "kysely";
import type { PublicDB } from "../visitor.js";

/**
 * This file's queries, typed by the generated tables and run on the visitor
 * transaction that `withAuthContext` provides: every method here runs inside
 * one request's transaction, and row security limits what it reads.
 */
const visitor = visitorDb<PublicDB>();

/** Practice logs and their ratings, and contact form submissions for staff. */
export class Practice extends Context.Service<Practice>()("dfg-rocks/practice", {
  make: Effect.sync(() => ({
    practiceLogs: Effect.fn("Practice.practiceLogs")(function* (
      materialId?: string,
      studentId?: string,
    ) {
      return yield* visitor.all(PracticeLogColumns, (k) => {
        let q = k.selectFrom("app_public.practice_logs").selectAll().orderBy("logged_at", "desc");
        if (materialId) {
          q = q.where("material_id", "=", materialId);
        }
        if (studentId) {
          q = q.where("student_id", "=", studentId);
        }
        return q;
      });
    }),
    createPracticeLog: Effect.fn("Practice.createPracticeLog")(function* (values: {
      studentId: string;
      materialId: string;
      rating?: number;
      durationMinutes?: number;
    }) {
      return yield* visitor.one(PracticeLogColumns, (k) =>
        k
          .insertInto("app_public.practice_logs")
          .values({
            student_id: values.studentId,
            material_id: values.materialId,
            rating: values.rating ?? null,
            duration_minutes: values.durationMinutes ?? null,
          })
          .returning([
            "id",
            "student_id",
            "material_id",
            "rating",
            "duration_minutes",
            "logged_at",
          ]),
      );
    }),
    ratePracticeLog: Effect.fn("Practice.ratePracticeLog")(function* (
      studentId: string,
      materialId: string,
      rating: number,
    ) {
      const existing = yield* visitor.maybe(PracticeLogColumns, (k) =>
        k
          .selectFrom("app_public.practice_logs")
          .selectAll()
          .where("student_id", "=", studentId)
          .where("material_id", "=", materialId)
          .where("rating", "is", null)
          .orderBy("logged_at", "desc")
          .limit(1),
      );

      if (Option.isSome(existing)) {
        return yield* visitor.one(PracticeLogColumns, (k) =>
          k
            .updateTable("app_public.practice_logs")
            .set({ rating })
            .where("id", "=", existing.value.id)
            .returning([
              "id",
              "student_id",
              "material_id",
              "rating",
              "duration_minutes",
              "logged_at",
            ]),
        );
      }

      return yield* visitor.one(PracticeLogColumns, (k) =>
        k
          .insertInto("app_public.practice_logs")
          .values({
            student_id: studentId,
            material_id: materialId,
            rating,
          })
          .returning([
            "id",
            "student_id",
            "material_id",
            "rating",
            "duration_minutes",
            "logged_at",
          ]),
      );
    }),
    practiceTakes: Effect.fn("Practice.practiceTakes")(function* (
      materialId: string,
      studentId?: string,
    ) {
      return yield* visitor.all(PracticeTakeColumns, (k) => {
        let q = k
          .selectFrom("app_public.practice_takes")
          .selectAll()
          .where("material_id", "=", materialId)
          .orderBy("taken_at", "asc");
        if (studentId) {
          q = q.where("student_id", "=", studentId);
        }
        return q;
      });
    }),
    /** The takes on materials still assigned to their student, oldest first. For staff. */
    assignedPracticeTakes: Effect.fn("Practice.assignedPracticeTakes")(function* (
      studentId?: string,
    ) {
      return yield* visitor.all(PracticeTakeColumns, (k) => {
        let q = k
          .selectFrom("app_public.practice_takes as pt")
          .innerJoin("app_public.student_materials as sm", (join) =>
            join
              .onRef("sm.material_id", "=", "pt.material_id")
              .onRef("sm.student_id", "=", "pt.student_id"),
          )
          .selectAll("pt")
          .orderBy("pt.taken_at", "asc");
        if (studentId) {
          q = q.where("pt.student_id", "=", studentId);
        }
        return q;
      });
    }),
    createPracticeTake: Effect.fn("Practice.createPracticeTake")(function* (values: {
      studentId: string;
      materialId: string;
      bpm: number;
      subdivision: number;
      notesHeard: number;
      onTimePct: number;
      meanOffsetMs: number;
      spreadMs: number;
    }) {
      return yield* visitor.one(PracticeTakeColumns, (k) =>
        k
          .insertInto("app_public.practice_takes")
          .values({
            student_id: values.studentId,
            material_id: values.materialId,
            bpm: values.bpm,
            subdivision: values.subdivision,
            notes_heard: values.notesHeard,
            on_time_pct: values.onTimePct,
            mean_offset_ms: values.meanOffsetMs,
            spread_ms: values.spreadMs,
          })
          .returningAll(),
      );
    }),
    /** The inbox leaves spam out; `spam: true` lists only the rows saved as spam. */
    listSubmissions: Effect.fn("Practice.listSubmissions")(function* (
      limit: number,
      offset: number,
      spam = false,
    ) {
      return yield* visitor.all(ContactSubmissionColumns, (k) =>
        k
          .selectFrom("app_public.contact_submissions as cs")
          .leftJoin("app_public.user_emails as ue", (join) =>
            join
              .on(sql`lower(ue.email)`, "=", sql`lower(cs.email)`)
              .on("ue.is_verified", "=", true),
          )
          .leftJoin("app_public.users as u", "u.id", "ue.user_id")
          .select([
            "cs.id",
            "cs.name",
            "cs.email",
            "cs.phone",
            "cs.contact_methods",
            "cs.instrument",
            "cs.format",
            "cs.message",
            "cs.ip_address",
            "cs.location_city",
            "cs.location_country",
            "cs.location_region",
            "cs.is_read",
            "cs.spam_reason",
            "cs.created_at",
            "u.id as account_id",
            "u.username as account_username",
          ])
          .where("cs.spam_reason", spam ? "is not" : "is", null)
          .orderBy("cs.created_at", "desc")
          .limit(limit)
          .offset(offset),
      );
    }),
    updateSubmissionRead: Effect.fn("Practice.updateSubmissionRead")(function* (
      id: string,
      isRead: boolean,
    ) {
      const row = yield* visitor.maybe(ContactSubmissionIdColumns, (k) =>
        k
          .updateTable("app_public.contact_submissions")
          .set({ is_read: isRead })
          .where("id", "=", id)
          .returning(["id"]),
      );
      return yield* Effect.fromOption(
        row,
        () => new NotFound({ message: "Contact submission not found" }),
      );
    }),
    /**
     * Moves a submission between the inbox and the spam list.
     *
     * The inbox leaves out every row whose `spam_reason` is set, so marking a row as spam
     * writes a reason and clearing it takes the reason away. A row marked as spam keeps its
     * reason: the reason says why it looked like spam, not that it is spam.
     */
    updateSubmissionSpam: Effect.fn("Practice.updateSubmissionSpam")(function* (
      id: string,
      isSpam: boolean,
      reason: string | null,
    ) {
      const row = yield* visitor.maybe(ContactSubmissionSpamColumns, (k) =>
        k
          .updateTable("app_public.contact_submissions")
          .set({ spam_reason: isSpam ? (reason ?? "marked by the teacher") : null })
          .where("id", "=", id)
          .returning(["id", "spam_reason"]),
      );
      return yield* Effect.fromOption(
        row,
        () => new NotFound({ message: "Contact submission not found" }),
      );
    }),
  })),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

const PracticeLogColumns = S.Struct({
  id: S.String,
  student_id: S.String,
  material_id: S.String,
  rating: S.NullOr(S.Number),
  duration_minutes: S.NullOr(S.Number),
  logged_at: S.Date,
});

const PracticeTakeColumns = S.Struct({
  id: S.String,
  student_id: S.String,
  material_id: S.String,
  bpm: S.Number,
  subdivision: S.Number,
  notes_heard: S.Number,
  on_time_pct: S.Number,
  mean_offset_ms: S.Number,
  spread_ms: S.Number,
  taken_at: S.Date,
});

const ContactSubmissionColumns = S.Struct({
  id: S.String,
  name: S.String,
  email: S.String,
  phone: S.NullOr(S.String),
  contact_methods: S.Array(ContactMethod),
  instrument: S.String,
  format: S.String,
  message: S.String,
  ip_address: S.NullOr(S.String),
  location_city: S.NullOr(S.String),
  location_country: S.NullOr(S.String),
  location_region: S.NullOr(S.String),
  is_read: S.Boolean,
  spam_reason: S.NullOr(S.String),
  created_at: S.Date,
  account_id: S.NullOr(S.String),
  account_username: S.NullOr(S.String),
});

const ContactSubmissionIdColumns = S.Struct({
  id: S.String,
});

const ContactSubmissionSpamColumns = S.Struct({
  id: S.String,
  spam_reason: S.NullOr(S.String),
});
