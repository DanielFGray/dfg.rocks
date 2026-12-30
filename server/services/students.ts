import { Effect, Context, Layer } from "effect";
import { visitorDb } from "@danielfgray/stompbox/visitor";
import * as S from "effect/Schema";
import type { BillingModel, LocationType } from "../../shared/schemas.js";
import type { PublicDB } from "../visitor.js";

const visitor = visitorDb<PublicDB>();

/** Learner-only work: the rates a learner is billed at. Accounts in general live in People. */
export class Students extends Context.Service<Students>()("dfg-rocks/students", {
  make: Effect.succeed({
    saveStudentRate: Effect.fn("Students.saveStudentRate")(function* (values: {
      studentId: string;
      rateCents: number;
      lessonDurationMinutes: number;
      locationType: LocationType;
      billingModel: BillingModel;
      notes: string | null;
    }) {
      return yield* visitor.one(
        StudentRatesColumns,
        (k) =>
          k
            .insertInto("app_public.student_rates")
            .values({
              student_id: values.studentId,
              rate_cents: values.rateCents,
              lesson_duration_minutes: values.lessonDurationMinutes,
              location_type: values.locationType,
              billing_model: values.billingModel,
              notes: values.notes,
            })
            .onConflict((oc) =>
              oc.columns(["student_id", "location_type"]).doUpdateSet({
                rate_cents: values.rateCents,
                lesson_duration_minutes: values.lessonDurationMinutes,
                billing_model: values.billingModel,
                notes: values.notes,
              }),
            )
            .returning([
              "id",
              "student_id",
              "rate_cents",
              "lesson_duration_minutes",
              "location_type",
              "billing_model",
              "notes",
              "created_at",
            ]),
      );
    }),
    listStudentRates: Effect.fn("Students.listStudentRates")(function* (
      studentId: string,
      locationType?: LocationType,
    ) {
      return yield* visitor.all(StudentRatesColumns, (k) => {
        let query = k
          .selectFrom("app_public.student_rates")
          .select([
            "id",
            "student_id",
            "rate_cents",
            "lesson_duration_minutes",
            "location_type",
            "billing_model",
            "notes",
            "created_at",
          ])
          .where("student_id", "=", studentId);
        if (locationType) query = query.where("location_type", "=", locationType);
        return query;
      });
    }),
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

const StudentRatesColumns = S.Struct({
  id: S.String,
  student_id: S.String,
  rate_cents: S.Number,
  lesson_duration_minutes: S.Number,
  location_type: S.Literals(["in_person_student_travels", "in_person_teacher_travels", "online", "studio"]),
  billing_model: S.Literals(["single_booking", "monthly_prepaid"]),
  notes: S.NullOr(S.String),
  created_at: S.Date,
});