import { Effect, Option, Context, Layer } from "effect";
import { sql } from "kysely";
import * as S from "effect/Schema";
import { visitorDb } from "@danielfgray/stompbox/visitor";
import type { DB } from "../../generated/db.js";
import { ContentVisibility } from "../../shared/schemas.js";
import { resolveAssignedTrackIndex } from "./notationService.js";
import { NotFound } from "@danielfgray/stompbox/http";

/**
 * This file's queries, typed by the generated tables and run on the visitor
 * transaction that `withAuthContext` provides: every method here runs inside
 * one request's transaction, and row security limits what it reads.
 */
const visitor = visitorDb<DB>();

/** The material library. */
export class Materials extends Context.Service<Materials>()("dfg-rocks/materials", {
  make: Effect.succeed({
    library: Effect.fn("Materials.library")(function* (values: { limit: number; offset: number }) {
        return yield* visitor.all(MaterialColumns, (k) =>
          k
            .selectFrom("app_public.materials")
            .select([
              "id",
              "title",
              "original_filename",
              "mime_type",
              "file_size",
              "visibility",
              "notation_tracks",
            ])
            .orderBy("created_at", "desc")
            .limit(values.limit)
            .offset(values.offset),
        );
      }),
      assignments: Effect.fn("Materials.assignments")(function* (studentId?: string) {
        return yield* visitor.all(AssignmentMaterialColumns, (k) => {
          let q = k
            .selectFrom("app_public.student_materials as sm")
            .innerJoin("app_public.materials as m", "m.id", "sm.material_id")
            .select((eb) => [
              "m.id",
              "m.title",
              "m.original_filename",
              "m.mime_type",
              eb.cast<number>("m.file_size", "integer").as("file_size"),
              "m.visibility",
              "m.notation_tracks",
              "sm.assigned_track_index",
            ]);
          if (studentId) {
            q = q.where("sm.student_id", "=", studentId);
          }
          return q;
        });
      }),
      /** Every assignment with the student's listening time, or those of one student. For staff. */
      assignedToStudents: Effect.fn("Materials.assignedToStudents")(function* (studentId?: string) {
        return yield* visitor.all(StudentAssignmentColumns, (k) => {
          let q = k
            .selectFrom("app_public.student_materials as sm")
            .innerJoin("app_public.materials as m", "m.id", "sm.material_id")
            .leftJoin("app_public.assignment_progress as ap", (join) =>
              join
                .onRef("ap.material_id", "=", "sm.material_id")
                .onRef("ap.student_id", "=", "sm.student_id"),
            )
            .select((eb) => [
              "sm.student_id",
              "m.id",
              "m.title",
              "m.original_filename",
              "m.mime_type",
              eb.cast<number>("m.file_size", "integer").as("file_size"),
              "m.visibility",
              "m.notation_tracks",
              "sm.assigned_track_index",
              eb.fn.coalesce("ap.listened_seconds", eb.val(0)).as("listened_seconds"),
            ]);
          if (studentId) {
            q = q.where("sm.student_id", "=", studentId);
          }
          return q;
        });
      }),
      assignStudentMaterial: Effect.fn("Materials.assignStudentMaterial")(function* (values: {
        studentId: string;
        materialId: string;
        assignedTrackIndex?: number | null;
      }) {
        const material = yield* Effect.fromOption(
          yield* visitor.maybe(
            MaterialNotationColumns,
            (k) =>
              k
                .selectFrom("app_public.materials")
                .select(["id", "notation_tracks"])
                .where("id", "=", values.materialId),
          ),
          () => new NotFound({ message: "Material not found" }),
        );
        const resolvedTrackIndex = yield* resolveAssignedTrackIndex(
          material.notation_tracks,
          values.assignedTrackIndex,
        );
        yield* visitor.exec((k) =>
          k
            .insertInto("app_public.student_materials")
            .values({
              student_id: values.studentId,
              material_id: values.materialId,
              assigned_track_index: resolvedTrackIndex,
            })
            .onConflict((oc) =>
              oc.columns(["student_id", "material_id"]).doUpdateSet({
                assigned_track_index: resolvedTrackIndex,
              }),
            ),
        );
      }),
      unassignStudentMaterial: Effect.fn("Materials.unassignStudentMaterial")(function* (
        studentId: string,
        materialId: string,
      ) {
        yield* visitor.exec((k) =>
          k
            .deleteFrom("app_public.student_materials")
            .where("student_id", "=", studentId)
            .where("material_id", "=", materialId),
        );
      }),
      /**
       * The student's listening time and self-reviews for one assignment. RLS also shows a
       * parent every child's rows, so the student is chosen here.
       */
      assignmentTracking: Effect.fn("Materials.assignmentTracking")(function* (values: {
        studentId: string;
        materialId: string;
      }) {
        const progress = yield* visitor.maybe(
          ProgressRow,
          (k) =>
            k
              .selectFrom("app_public.assignment_progress")
              .select("listened_seconds")
              .where("student_id", "=", values.studentId)
              .where("material_id", "=", values.materialId),
        );
        const reviews = yield* visitor.all(AssignmentReviewColumns, (k) =>
          k
            .selectFrom("app_public.assignment_reviews")
            .select(["id", "material_id", "stars", "listened_seconds", "created_at"])
            .where("student_id", "=", values.studentId)
            .where("material_id", "=", values.materialId)
            .orderBy("created_at", "desc"),
        );
        return { listened_seconds: Option.getOrNull(progress)?.listened_seconds ?? 0, reviews };
      }),
      recordAssignmentPlayback: Effect.fn("Materials.recordAssignmentPlayback")(function* (values: {
        studentId: string;
        materialId: string;
        seconds: number;
      }) {
        yield* assertAssignedMaterial(values.materialId);
        return yield* visitor.one(
          AssignmentProgressReturnRow,
          (k) =>
            k
              .insertInto("app_public.assignment_progress")
              .values((eb) => ({
                student_id: values.studentId,
                material_id: values.materialId,
                listened_seconds: values.seconds,
                last_played_at: eb.fn("now", []),
                updated_at: eb.fn("now", []),
              }))
              .onConflict((oc) =>
                oc.columns(["student_id", "material_id"]).doUpdateSet((eb) => ({
                  listened_seconds: eb(
                    eb.ref("app_public.assignment_progress.listened_seconds"),
                    "+",
                    values.seconds,
                  ),
                  last_played_at: eb.fn("now", []),
                  updated_at: eb.fn("now", []),
                })),
              )
              .returning(["material_id", "listened_seconds", "updated_at"]),
        );
      }),
      createAssignmentReview: Effect.fn("Materials.createAssignmentReview")(function* (values: {
        studentId: string;
        materialId: string;
        stars: number;
      }) {
        const row = yield* visitor.maybe(
          S.Struct({
            material_id: S.String,
            listened_seconds: S.NullOr(S.Finite),
          }),
          (k) =>
            k
              .selectFrom("app_public.student_materials as sm")
              .leftJoin("app_public.assignment_progress as ap", (join) =>
                join
                  .onRef("ap.material_id", "=", "sm.material_id")
                  .onRef("ap.student_id", "=", "sm.student_id"),
              )
              .select(["sm.material_id", "ap.listened_seconds"])
              .where("sm.student_id", "=", values.studentId)
              .where("sm.material_id", "=", values.materialId),
        );

        return yield* visitor.one(
          AssignmentReviewColumns,
          (k) =>
            k
              .insertInto("app_public.assignment_reviews")
              .values({
                student_id: values.studentId,
                material_id: values.materialId,
                stars: values.stars,
                listened_seconds: Option.getOrNull(row)?.listened_seconds ?? 0,
              })
              .returning(["id", "material_id", "stars", "listened_seconds", "created_at"]),
        );
      }),
      assignmentNotes: Effect.fn("Materials.assignmentNotes")(function* (materialId: string) {
        return Option.getOrNull(
          yield* visitor.maybe(
            AssignmentNotesRow,
            (k) =>
              k
                .selectFrom("app_public.assignment_notes")
                .selectAll()
                .where("material_id", "=", materialId),
          ),
        );
      }),
      upsertAssignmentNotes: Effect.fn("Materials.upsertAssignmentNotes")(function* (values: {
        studentId: string;
        materialId: string;
        body: string;
      }) {
        return yield* visitor.one(
          AssignmentNotesRow,
          (k) =>
            k
              .insertInto("app_public.assignment_notes")
              .values({
                student_id: values.studentId,
                material_id: values.materialId,
                body: values.body,
              })
              .onConflict((oc) =>
                oc.columns(["student_id", "material_id"]).doUpdateSet({
                  body: values.body,
                  updated_at: sql`now()`,
                }),
              )
              .returning(["id", "student_id", "material_id", "body", "created_at", "updated_at"]),
        );
      }),
      assignMaterial: Effect.fn("Materials.assignMaterial")(function* (values: {
        studentId: string;
        materialId: string;
        assignedTrackIndex: number | string | null | undefined;
      }) {
        const material = yield* Effect.fromOption(
          yield* visitor.maybe(
            MaterialNotationColumns,
            (k) =>
              k
                .selectFrom("app_public.materials")
                .select(["id", "notation_tracks"])
                .where("id", "=", values.materialId),
          ),
          () => new NotFound({ message: "Material not found" }),
        );
        const resolvedTrackIndex = yield* resolveAssignedTrackIndex(
          material.notation_tracks,
          values.assignedTrackIndex,
        );
        yield* visitor.exec((k) =>
          k
            .insertInto("app_public.student_materials")
            .values({
              student_id: values.studentId,
              material_id: values.materialId,
              assigned_track_index: resolvedTrackIndex,
            })
            .onConflict((oc) =>
              oc.columns(["student_id", "material_id"]).doUpdateSet({
                assigned_track_index: resolvedTrackIndex,
              }),
            ),
        );
      }),
      unassignMaterial: Effect.fn("Materials.unassignMaterial")(function* (
        studentId: string,
        materialId: string,
      ) {
        yield* visitor.exec((k) =>
          k
            .deleteFrom("app_public.student_materials")
            .where("student_id", "=", studentId)
            .where("material_id", "=", materialId),
        );
      }),
      deleteMaterial: Effect.fn("Materials.deleteMaterial")(function* (id: string) {
        const row = yield* visitor.maybe(
          S.Struct({ id: S.String }),
          (k) =>
            k.deleteFrom("app_public.materials").where("id", "=", id).returning(["id"]),
        );
        return yield* Effect.fromOption(row, () =>
          new NotFound({ message: "Material not found" }),
        );
      }),
      assertAssignedMaterial: Effect.fn("Materials.assertAssignedMaterial")(function* (materialId: string) {
        const row = yield* visitor.maybe(
          S.Struct({ material_id: S.String }),
          (k) =>
            k
              .selectFrom("app_public.student_materials")
              .select("material_id")
              .where("material_id", "=", materialId),
        );
        return yield* Effect.fromOption(row, () =>
          new NotFound({ message: "Assignment not found" }),
        );
      }),
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

const assertAssignedMaterial = (materialId: string) =>
  Effect.gen(function* () {
    const row = yield* visitor.maybe(
      S.Struct({ material_id: S.String }),
      (k) =>
        k
          .selectFrom("app_public.student_materials")
          .select("material_id")
          .where("material_id", "=", materialId),
    );
    return yield* Effect.fromOption(row, () => new NotFound({ message: "Assignment not found" }));
  });

const MaterialColumns = S.Struct({
  id: S.String,
  title: S.String,
  original_filename: S.String,
  mime_type: S.String,
  file_size: S.Finite,
  visibility: ContentVisibility,
  notation_tracks: S.NullOr(S.Unknown),
});

const AssignmentMaterialColumns = S.Struct({
  id: S.String,
  title: S.String,
  original_filename: S.String,
  mime_type: S.String,
  file_size: S.Finite,
  visibility: ContentVisibility,
  notation_tracks: S.NullOr(S.Unknown),
  assigned_track_index: S.NullOr(S.Finite),
});

const StudentAssignmentColumns = S.Struct({
  ...AssignmentMaterialColumns.fields,
  student_id: S.String,
  listened_seconds: S.Finite,
});

const MaterialNotationColumns = S.Struct({
  id: S.String,
  notation_tracks: S.NullOr(S.Unknown),
});

const ProgressRow = S.Struct({
  listened_seconds: S.Finite,
});

const AssignmentReviewColumns = S.Struct({
  id: S.String,
  material_id: S.String,
  stars: S.Number,
  listened_seconds: S.Finite,
  created_at: S.Date,
});

const AssignmentProgressReturnRow = S.Struct({
  material_id: S.String,
  listened_seconds: S.Finite,
  updated_at: S.Date,
});

const AssignmentNotesRow = S.Struct({
  id: S.String,
  student_id: S.String,
  material_id: S.String,
  body: S.String,
  created_at: S.Date,
  updated_at: S.Date,
});
