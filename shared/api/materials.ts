import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { Admin, Csrf, Session } from "./guards.js";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as Multipart from "effect/http/Multipart";
import { Schema as S } from "effect";
import {
  ContentVisibility,
  AssignedMaterial,
  AssignmentNote,
  AssignmentProgress,
  AssignmentReview,
  AssignmentTracking,
  Material,
  StudentAssignments,
  SuccessResponse,
} from "../schemas.js";
import { params, PaginationQuery } from "./fields.js";

const AssignStudentMaterialPayload = S.Struct({
  material_id: S.String,
  assigned_track_index: S.optional(S.NullishOr(S.Finite)),
});

const RecordAssignmentPlaybackPayload = S.Struct({
  seconds: S.Finite,
});

const CreateAssignmentReviewPayload = S.Struct({
  stars: S.Finite,
});

const AssignmentNotePayload = S.Struct({
  body: S.String,
});

const UploadMaterialPayload = S.Struct({
  file: Multipart.SingleFileSchema,
  title: S.String,
  visibility: ContentVisibility,
}).pipe(HttpApiSchema.asMultipart());

export const materialsGroup = HttpApiGroup.make("materials")
  .add(
    HttpApiEndpoint.get("library", "/library", {
      query: PaginationQuery,
      success: S.Array(Material),
    }),
  )
  .add(
    HttpApiEndpoint.get("assignments", "/assignments", {
      success: S.Array(AssignedMaterial),
    }),
  )
  .add(
    // Staff only. Every student, or the one named, so a change can refresh one student.
    HttpApiEndpoint.get("studentAssignments", "/assignments/students", {
      query: S.Struct({ student_id: S.optional(S.String) }),
      success: S.Array(StudentAssignments),
    }),
  )
  .add(
    HttpApiEndpoint.post("assignStudentMaterial", "/assignments/students/:studentId/assign", {
      params: params("studentId"),
      payload: AssignStudentMaterialPayload,
      success: SuccessResponse,
    }),
  )
  .add(
    HttpApiEndpoint.delete(
      "unassignStudentMaterial",
      "/assignments/students/:studentId/assign/:materialId",
      {
        params: params("studentId", "materialId"),
        success: SuccessResponse,
      },
    ),
  )
  .add(
    HttpApiEndpoint.get("assignmentTracking", "/assignments/:materialId/tracking", {
      params: params("materialId"),
      success: AssignmentTracking,
    }),
  )
  .add(
    HttpApiEndpoint.post("recordAssignmentPlayback", "/assignments/:materialId/playback", {
      params: params("materialId"),
      payload: RecordAssignmentPlaybackPayload,
      success: AssignmentProgress,
    }),
  )
  .add(
    HttpApiEndpoint.post("createAssignmentReview", "/assignments/:materialId/reviews", {
      params: params("materialId"),
      payload: CreateAssignmentReviewPayload,
      success: AssignmentReview,
    }),
  )
  .add(
    HttpApiEndpoint.get("assignmentNotes", "/assignments/:materialId/notes", {
      params: params("materialId"),
      success: S.NullOr(AssignmentNote),
    }),
  )
  .add(
    HttpApiEndpoint.put("upsertAssignmentNotes", "/assignments/:materialId/notes", {
      params: params("materialId"),
      payload: AssignmentNotePayload,
      success: AssignmentNote,
    }),
  )
  .add(
    HttpApiEndpoint.get("materialDownload", "/materials/:id/download", {
      params: params("id"),
    }),
  )
  .middleware(Session)
  .prefix("/api");

export const materialsAdminGroup = HttpApiGroup.make("materialsAdmin")
  .add(
    HttpApiEndpoint.post("assignMaterial", "/students/:id/assign", {
      params: params("id"),
      payload: AssignStudentMaterialPayload,
      success: SuccessResponse,
    }),
  )
  .add(
    HttpApiEndpoint.delete("unassignMaterial", "/students/:id/assign/:materialId", {
      params: params("id", "materialId"),
      success: SuccessResponse,
    }),
  )
  .add(
    HttpApiEndpoint.delete("deleteMaterial", "/materials/:id", {
      params: params("id"),
      success: SuccessResponse,
    }),
  )
  .add(
    HttpApiEndpoint.post("uploadMaterial", "/materials/upload", {
      payload: UploadMaterialPayload,
      success: Material,
    }),
  )
  .middleware(Csrf)
  .middleware(Admin)
  .middleware(Session)
  .prefix("/api/admin");
