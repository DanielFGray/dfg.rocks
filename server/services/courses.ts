import { Effect, Option, Context, Layer } from "effect";
import { visitorDb } from "@danielfgray/stompbox/visitor";
import { sql } from "kysely";
import * as S from "effect/Schema";
import {
  ContentVisibility,
  Module,
  type RichTextDocument,
  Material,
  AccountRole,
} from "../../shared/schemas.js";
import { extractMaterialIds } from "../../shared/content.js";
import * as Struct from "effect/Struct";
import { NotFound } from "@danielfgray/stompbox/http";
import type { PublicDB } from "../visitor.js";

/**
 * This file's queries, typed by the generated tables and run on the visitor
 * transaction that `withAuthContext` provides: every method here runs inside
 * one request's transaction, and row security limits what it reads.
 */
const visitor = visitorDb<PublicDB>();

/** Courses, their modules and enrollments. */
export class Courses extends Context.Service<Courses>()("dfg-rocks/courses", {
  make: Effect.sync(() => ({
    courses: Effect.fn("Courses.courses")(function* (studentId?: string) {
      return yield* visitor.all(CourseColumns, (k) => {
        let q = k
          .selectFrom("app_public.courses")
          .select(["id", "title", "description", "instrument", "visibility"]);
        if (studentId) {
          q = q.where(sql<boolean>`app_public.can_read_course(id, ${studentId}::uuid)`);
        }
        return q;
      });
    }),
    courseById: Effect.fn("Courses.courseById")(function* (courseId: string) {
      const row = yield* visitor.maybe(CourseDetailColumns, (k) =>
        k
          .with("course_data", (qb) =>
            qb
              .selectFrom("app_public.courses")
              .select(["id", "title", "description", "instrument", "visibility"])
              .where("id", "=", courseId),
          )
          .with("mods", (qb) =>
            qb
              .selectFrom("app_public.modules")
              .select(["id", "course_id", "title", "content", "sort_order"])
              .where("course_id", "=", courseId)
              .orderBy("sort_order"),
          )
          .with("mod_mats", (qb) =>
            qb
              .selectFrom("app_public.module_materials as mm")
              .innerJoin("app_public.materials as mat", "mat.id", "mm.material_id")
              .innerJoin("app_public.modules as mod", "mod.id", "mm.module_id")
              .where("mod.course_id", "=", courseId)
              .select((eb) => [
                "mm.module_id",
                "mat.id",
                "mat.title",
                "mat.original_filename",
                "mat.mime_type",
                eb.cast("mat.file_size", "integer").as("file_size"),
                "mat.visibility",
                "mat.notation_tracks",
                "mm.sort_order",
              ])
              .orderBy("mm.sort_order"),
          )
          .selectFrom("course_data")
          .select(["id", "title", "description", "instrument", "visibility"])
          .select((eb) => [
            eb.fn
              .coalesce(sql`(SELECT json_agg(row_to_json(mods.*)) FROM mods)`, sql`'[]'::json`)
              .as("modules_json"),
            eb.fn
              .coalesce(
                sql`(SELECT json_agg(row_to_json(mod_mats.*)) FROM mod_mats)`,
                sql`'[]'::json`,
              )
              .as("materials_json"),
          ]),
      );
      const rows = yield* Effect.fromOption(row, () => new NotFound({ message: "Course not found" }));

      const modulesJson = yield* S.decodeUnknownEffect(S.Array(Module))(rows.modules_json).pipe(
        Effect.orDie,
      );
      const materialsJson = yield* S.decodeUnknownEffect(S.Array(CourseMaterial))(
        rows.materials_json,
      ).pipe(Effect.orDie);

      const matsByModule = new Map<string, S.Schema.Type<typeof CourseMaterial>[]>();
      for (const mat of materialsJson) {
        const list = matsByModule.get(mat.module_id) || [];
        list.push(mat);
        matsByModule.set(mat.module_id, list);
      }

      const { modules_json: _modules_json, materials_json: _materials_json, ...course } = rows;
      const modulesWithMaterials = modulesJson.map((mod) => ({
        ...mod,
        materials: matsByModule.get(mod.id) || [],
      }));

      return { ...course, modules: modulesWithMaterials };
    }),
    /**
     * Whether the course exists, whatever the caller may read. A caller asks after a course it cannot
     * read, to tell a locked course from a missing one. Runs in the caller's visitor transaction.
     */
    courseExists: Effect.fn("Courses.courseExists")(function* (courseId: string) {
      const row = yield* visitor.maybe(
        S.Struct({ exists: S.Boolean }),
        (k) =>
          k.selectNoFrom(sql<boolean>`app_public.course_exists(${courseId}::uuid)`.as("exists")),
      );
      return Option.exists(row, (r) => r.exists === true);
    }),

    listCourses: Effect.fn("Courses.listCourses")(function* () {
      return yield* visitor.all(
        CourseColumns,
        (k) =>
          k
            .selectFrom("app_public.courses")
            .select(["id", "title", "description", "instrument", "visibility"]),
      );
    }),
    listCourseStudents: Effect.fn("Courses.listCourseStudents")(function* (courseId: string) {
      return yield* visitor.all(CourseStudentColumns, (k) =>
        k
          .selectFrom("app_public.enrollments as e")
          .innerJoin("app_public.users as u", "u.id", "e.student_id")
          .where("e.course_id", "=", courseId)
          .select(["u.id", "u.username", "u.name", "u.role", "u.is_verified"])
          .select((eb) =>
            eb
              .selectFrom("app_public.user_emails")
              .select("email")
              .whereRef("app_public.user_emails.user_id", "=", "u.id")
              .where("is_primary", "=", true)
              .as("email"),
          ),
      );
    }),
    createCourse: Effect.fn("Courses.createCourse")(function* (values: {
      title: string;
      description: string;
      instrument: string;
      visibility?: ContentVisibility;
    }) {
      return yield* visitor.one(
        CourseColumns,
        (k) =>
          k
            .insertInto("app_public.courses")
            .values(values)
            .returning(["id", "title", "description", "instrument", "visibility"]),
      );
    }),
    updateCourse: Effect.fn("Courses.updateCourse")(function* (
      id: string,
      updates: Partial<{
        title: string;
        description: string;
        instrument: string;
        visibility: ContentVisibility;
      }>,
    ) {
      const row = yield* visitor.maybe(
        CourseColumns,
        (k) =>
          k
            .updateTable("app_public.courses")
            .set(updates)
            .where("id", "=", id)
            .returning(["id", "title", "description", "instrument", "visibility"]),
      );
      return Option.getOrUndefined(row);
    }),
    deleteCourse: Effect.fn("Courses.deleteCourse")(function* (id: string) {
      yield* visitor.exec((k) => k.deleteFrom("app_public.courses").where("id", "=", id));
    }),
    getModule: Effect.fn("Courses.getModule")(function* (id: string) {
      const row = yield* visitor.maybe(
        ModuleColumns,
        (k) =>
          k
            .selectFrom("app_public.modules")
            .select(["id", "course_id", "title", "content", "sort_order"])
            .where("id", "=", id),
      );
      const found = yield* Effect.fromOption(row, () => new NotFound({ message: "Module not found" }));
      return yield* S.decodeUnknownEffect(Module)(found).pipe(Effect.orDie);
    }),
    createModule: Effect.fn("Courses.createModule")(function* (
      courseId: string,
      values: {
        title: string;
        sort_order: number;
      },
    ) {
      const row = yield* visitor.one(
        ModuleColumns,
        (k) =>
          k
            .insertInto("app_public.modules")
            .values({
              course_id: courseId,
              title: values.title,
              sort_order: values.sort_order,
            })
            .returning(["id", "course_id", "title", "content", "sort_order"]),
      );
      return yield* S.decodeUnknownEffect(Module)(row).pipe(Effect.orDie);
    }),
    updateModule: Effect.fn("Courses.updateModule")(function* (
      id: string,
      updates: {
        title?: string;
        sort_order?: number;
        content?: RichTextDocument | null;
      },
    ) {
      const moduleUpdates: Record<string, unknown> = {};
      if (updates.title !== undefined) {
        moduleUpdates.title = updates.title;
      }
      if (updates.content !== undefined) {
        moduleUpdates.content = updates.content ? JSON.stringify(updates.content) : null;
      }
      if (updates.sort_order !== undefined) {
        moduleUpdates.sort_order = updates.sort_order;
      }
      const row = yield* visitor.maybe(
        ModuleColumns,
        (k) =>
          k
            .updateTable("app_public.modules")
            .set(moduleUpdates)
            .where("id", "=", id)
            .returning(["id", "course_id", "title", "content", "sort_order"]),
      );
      const found = yield* Effect.fromOption(row, () => new NotFound({ message: "Module not found" }));
      const mod = yield* S.decodeUnknownEffect(Module)(found).pipe(Effect.orDie);
      if (updates.content !== undefined) {
        const materialIds = updates.content === null ? [] : extractMaterialIds(updates.content);
        if (materialIds.length > 0) {
          yield* visitor.exec((k) =>
            k
              .deleteFrom("app_public.module_materials")
              .where("module_id", "=", id)
              .where("material_id", "not in", materialIds),
          );
        } else {
          yield* visitor.exec((k) =>
            k.deleteFrom("app_public.module_materials").where("module_id", "=", id),
          );
        }
        if (materialIds.length > 0) {
          yield* visitor.exec((k) =>
            k
              .insertInto("app_public.module_materials")
              .values(
                materialIds.map((materialId, index) => ({
                  module_id: id,
                  material_id: materialId,
                  sort_order: index,
                })),
              )
              .onConflict((oc) => oc.doNothing()),
          );
        }
      }
      return mod;
    }),
    deleteModule: Effect.fn("Courses.deleteModule")(function* (id: string) {
      yield* visitor.exec((k) => k.deleteFrom("app_public.modules").where("id", "=", id));
    }),
    enrollStudent: Effect.fn("Courses.enrollStudent")(function* (studentId: string, courseId: string) {
      yield* visitor.exec((k) =>
        k
          .insertInto("app_public.enrollments")
          .values({
            student_id: studentId,
            course_id: courseId,
          })
          .onConflict((oc) => oc.doNothing()),
      );
    }),
    unenrollStudent: Effect.fn("Courses.unenrollStudent")(function* (studentId: string, courseId: string) {
      yield* visitor.exec((k) =>
        k
          .deleteFrom("app_public.enrollments")
          .where("student_id", "=", studentId)
          .where("course_id", "=", courseId),
      );
    }),
  })),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

const CourseColumns = S.Struct({
  id: S.String,
  title: S.String,
  description: S.String,
  instrument: S.String,
  visibility: ContentVisibility,
});

const CourseDetailColumns = S.Struct({
  id: S.String,
  title: S.String,
  description: S.String,
  instrument: S.String,
  visibility: ContentVisibility,
  modules_json: S.Unknown,
  materials_json: S.Unknown,
});

const CourseStudentColumns = S.Struct({
  id: S.String,
  username: S.String,
  name: S.NullOr(S.String),
  role: AccountRole,
  is_verified: S.Boolean,
  email: S.NullOr(S.String),
});

const ModuleColumns = S.Struct({
  id: S.String,
  course_id: S.String,
  title: S.String,
  content: S.Unknown,
  sort_order: S.Number,
});

const CourseMaterial = Material.mapFields(
  Struct.assign({
    module_id: S.String,
    sort_order: S.Finite,
  }),
);
