import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Effect, Schema as S } from "effect";
import { withAuthContext } from "../visitor.js";
import { Contract } from "../../shared/httpApi.js";
import { CurrentSession, type SignedIn } from "../../shared/api/guards.js";
import {
  AssignedMaterial,
  Material,
  type Material as MaterialResponse,
  StudentAssignments,
} from "../../shared/schemas.js";
import { Materials } from "../services/materials.js";
import { People } from "../services/people.js";
import { Practice } from "../services/practice.js";
import { resolveEffectiveStudent } from "../services/sessions.js";
import { Files, toMaterialResponse } from "../services/files.js";
import { Forbidden, NotFound } from "@danielfgray/stompbox/http";

const assertCanManageAssignments = Effect.fnUntraced(function* (auth: SignedIn) {
  if (auth.user.role !== "admin" && auth.user.role !== "teacher") {
    return yield* new Forbidden({ message: "Forbidden", reason: "access_denied" });
  }
});

const assertCanTrackOwnAssignments = Effect.fnUntraced(function* (auth: SignedIn) {
  if (auth.user.role !== "student" && auth.user.role !== "parent") {
    return yield* new Forbidden({ message: "Forbidden", reason: "access_denied" });
  }
});

export const MaterialsApiGroupLive = HttpApiBuilder.group(Contract, "materials", (handlers) =>
  handlers
    .handle(
      "library",
      Effect.fnUntraced(function* ({ query }) {
        const auth = yield* CurrentSession;
        const rows = yield* Materials.use((materialService) =>
          materialService
            .library({
              limit: query.limit ?? 50,
              offset: query.offset ?? 0,
            })
            .pipe(withAuthContext(auth.session.id)),
        );
        return yield* S.decodeUnknownEffect(S.Array(Material))(rows).pipe(Effect.orDie);
      }),
    )
    .handle(
      "assignments",
      Effect.fnUntraced(function* () {
        const auth = yield* CurrentSession;
        const effective = resolveEffectiveStudent(auth);
        const filterStudentId = effective.isActing ? effective.studentId : undefined;
        const rows = yield* Materials.use((materialService) =>
          materialService.assignments(filterStudentId).pipe(withAuthContext(auth.session.id)),
        );
        return yield* S.decodeUnknownEffect(S.Array(AssignedMaterial))(rows).pipe(Effect.orDie);
      }),
    )
    .handle(
      "studentAssignments",
      Effect.fnUntraced(function* ({ query }) {
        const auth = yield* CurrentSession;
        yield* assertCanManageAssignments(auth);
        const people = yield* People;
        const materials = yield* Materials;
        const practice = yield* Practice;
        const [students, assigned, takes] = yield* Effect.all([
          people.listPeople("student", query.student_id),
          materials.assignedToStudents(query.student_id),
          practice.assignedPracticeTakes(query.student_id),
        ]).pipe(withAuthContext(auth.session.id));
        const takesByAssignment = Map.groupBy(
          takes,
          (take) => `${take.student_id} ${take.material_id}`,
        );
        const byStudent = Map.groupBy(assigned, (row) => row.student_id);
        return yield* S.decodeUnknownEffect(S.toType(S.Array(StudentAssignments)))(
          students.map((student) => ({
            ...student,
            materials: (byStudent.get(student.id) ?? []).map((material) => ({
              ...material,
              takes: takesByAssignment.get(`${student.id} ${material.id}`) ?? [],
            })),
          })),
        ).pipe(Effect.orDie);
      }),
    )
    .handle(
      "assignStudentMaterial",
      Effect.fnUntraced(function* ({ params, payload }) {
        const auth = yield* CurrentSession;
        yield* assertCanManageAssignments(auth);
        yield* Materials.use((materialService) =>
          materialService
            .assignStudentMaterial({
              studentId: params.studentId,
              materialId: payload.material_id,
              assignedTrackIndex: payload.assigned_track_index,
            })
            .pipe(withAuthContext(auth.session.id)),
        );
        return { success: true as const };
      }),
    )
    .handle(
      "unassignStudentMaterial",
      Effect.fnUntraced(function* ({ params }) {
        const auth = yield* CurrentSession;
        yield* assertCanManageAssignments(auth);
        yield* Materials.use((materialService) =>
          materialService
            .unassignStudentMaterial(params.studentId, params.materialId)
            .pipe(withAuthContext(auth.session.id)),
        );
        return { success: true as const };
      }),
    )
    .handle(
      "recordAssignmentPlayback",
      Effect.fnUntraced(function* ({ params, payload }) {
        const auth = yield* CurrentSession;
        yield* assertCanTrackOwnAssignments(auth);
        const effective = resolveEffectiveStudent(auth);
        const row = yield* Materials.use((materialService) =>
          materialService
            .recordAssignmentPlayback({
              studentId: effective.studentId,
              materialId: params.materialId,
              seconds: payload.seconds,
            })
            .pipe(withAuthContext(auth.session.id)),
        );
        return row;
      }),
    )
    .handle(
      "assignmentTracking",
      Effect.fnUntraced(function* ({ params }) {
        const auth = yield* CurrentSession;
        yield* assertCanTrackOwnAssignments(auth);
        const effective = resolveEffectiveStudent(auth);
        return yield* Materials.use((materialService) =>
          materialService
            .assignmentTracking({ studentId: effective.studentId, materialId: params.materialId })
            .pipe(withAuthContext(auth.session.id)),
        );
      }),
    )
    .handle(
      "createAssignmentReview",
      Effect.fnUntraced(function* ({ params, payload }) {
        const auth = yield* CurrentSession;
        yield* assertCanTrackOwnAssignments(auth);
        const effective = resolveEffectiveStudent(auth);
        const row = yield* Materials.use((materialService) =>
          materialService
            .createAssignmentReview({
              studentId: effective.studentId,
              materialId: params.materialId,
              stars: payload.stars,
            })
            .pipe(withAuthContext(auth.session.id)),
        );
        return row;
      }),
    )
    .handle(
      "assignmentNotes",
      Effect.fnUntraced(function* ({ params }) {
        const auth = yield* CurrentSession;
        const row = yield* Materials.use((materialService) =>
          materialService.assignmentNotes(params.materialId).pipe(withAuthContext(auth.session.id)),
        );
        if (!row) {
          return null;
        }
        return row;
      }),
    )
    .handle(
      "upsertAssignmentNotes",
      Effect.fnUntraced(function* ({ params, payload }) {
        const auth = yield* CurrentSession;
        const effective = resolveEffectiveStudent(auth);
        const row = yield* Materials.use((materialService) =>
          materialService
            .upsertAssignmentNotes({
              studentId: effective.studentId,
              materialId: params.materialId,
              body: payload.body,
            })
            .pipe(withAuthContext(auth.session.id)),
        );
        return row;
      }),
    )
    .handle(
      "materialDownload",
      Effect.fnUntraced(function* (context) {
        const auth = yield* CurrentSession;
        const { params } = context;
        const fileInfo = yield* Files.use(
          Effect.fnUntraced(function* (fileService) {
            const located = yield* fileService
              .locateForDownload(params.id)
              .pipe(withAuthContext(auth.session.id));
            return yield* fileService.openDownload(located);
          }),
        );
        return HttpServerResponse.fromWeb(
          new Response(fileInfo.stream as unknown as BodyInit, {
            headers: {
              "content-type": fileInfo.mimeType,
              "content-disposition":
                fileInfo.mimeType === "application/pdf"
                  ? `inline; filename="${encodeURIComponent(fileInfo.filename)}"`
                  : `attachment; filename="${encodeURIComponent(fileInfo.filename)}"`,
            },
          }),
        );
      }),
    ),
);

export const MaterialsAdminApiGroupLive = HttpApiBuilder.group(
  Contract,
  "materialsAdmin",
  (handlers) =>
    handlers
      .handle(
        "assignMaterial",
        Effect.fnUntraced(function* ({ params, payload }) {
          const auth = yield* CurrentSession;
          yield* Materials.use((materialService) =>
            materialService
              .assignMaterial({
                studentId: params.id,
                materialId: payload.material_id,
                assignedTrackIndex: payload.assigned_track_index,
              })
              .pipe(withAuthContext(auth.session.id)),
          );
          return { success: true as const };
        }),
      )
      .handle(
        "unassignMaterial",
        Effect.fnUntraced(function* (context) {
          const auth = yield* CurrentSession;
          const { params } = context;
          yield* Materials.use((materialService) =>
            materialService
              .unassignMaterial(params.id, params.materialId)
              .pipe(withAuthContext(auth.session.id)),
          );
          return { success: true as const };
        }),
      )
      .handle(
        "deleteMaterial",
        Effect.fnUntraced(function* (context) {
          const auth = yield* CurrentSession;
          const { params } = context;
          const row = yield* Materials.use((materialService) =>
            materialService.deleteMaterial(params.id).pipe(withAuthContext(auth.session.id)),
          );
          if (!row) {
            return yield* new NotFound({ message: "Material not found" });
          }
          return { success: true as const };
        }),
      )
      .handle(
        "uploadMaterial",
        Effect.fnUntraced(function* ({ payload }) {
          const auth = yield* CurrentSession;
          return (yield* Files.use(
            Effect.fnUntraced(function* (fileService) {
              const prepared = yield* fileService.prepareUpload(payload.file);
              const existing = yield* fileService
                .findByContentHash(prepared.contentHash)
                .pipe(withAuthContext(auth.session.id));
              if (existing) {
                yield* fileService.ensureStoredBlob(existing, prepared.bytes);
                return toMaterialResponse(existing);
              }
              yield* fileService.putBytes(prepared.location, prepared.bytes);
              const outcome = yield* fileService
                .insertUploadedMaterial({
                  title: payload.title,
                  filename: prepared.filename,
                  location: prepared.location,
                  contentHash: prepared.contentHash,
                  mimeType: prepared.mimeType,
                  bytes: prepared.bytes,
                  visibility: payload.visibility,
                  notationTracks: prepared.notationTracks,
                  uploadedBy: auth.user.id,
                })
                .pipe(
                  withAuthContext(auth.session.id),
                  Effect.onError(() => fileService.cleanupObject(prepared.location)),
                );
              if (outcome._tag === "Created") {
                return outcome.material;
              }
              yield* fileService.ensureStoredBlob(outcome.material, prepared.bytes);
              return toMaterialResponse(outcome.material);
            }),
          )) as MaterialResponse;
        }),
      ),
);
