import { Effect } from "effect";
import { withAuthContext } from "../../../server/visitor.js";
import * as S from "effect/Schema";
import { useState } from "react";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import { requireCapability } from "../../lib/requireCapability.js";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createServerFn } from "@tanstack/react-start";
import { getCookie } from "@tanstack/react-start/server";
import { api } from "../../lib/api.js";
import { getErrorMessage } from "../../lib/errors.js";
import type { Lesson, User, LocationType } from "../../../shared/schemas.js";
import { Button } from "../../components/ui/Button.js";
import { EmptyState } from "../../components/ui/EmptyState.js";
import { ConfirmDialog } from "../../components/ui/ConfirmDialog.js";
import { formatDateTime } from "../../components/lessons/helpers.js";
import { NoteEditorModal } from "../../components/lessons/NoteEditorModal.js";
import type { NoteEditorState, NoteFormValues } from "../../components/lessons/NoteEditorModal.js";
import { EditLessonModal } from "../../components/lessons/EditLessonModal.js";
import { NewLessonModal } from "../../components/lessons/NewLessonModal.js";
import { LessonCard } from "../../components/lessons/LessonCard.js";
import {
  CancelDepositChoice,
  type DepositChoice,
} from "../../components/lessons/CancelDepositChoice.js";
import { runServerEffect } from "../../lib/serverEffect.js";
import { People } from "../../../server/services/people.js";
import { Lessons } from "../../../server/services/lessons.js";
import {
  serializeLesson,
  serializeLessonNote,
  normalizeStudents,
} from "../../../shared/responseMappers.js";
import { Sessions } from "../../../server/services/sessions.js";

const getLessonsPageData = createServerFn({ method: "GET" }).handler(() =>
  runServerEffect(
    Effect.gen(function* () {
      const session = yield* Sessions.use((sessions) =>
        sessions.requireAdminSession(getCookie("session")),
      );
      const [lessons, students] = yield* Effect.all([
        Lessons.use((lessonService) =>
          lessonService.listLessons({
            limit: 50,
            offset: 0,
          }),
        ),
        People.use((people) => people.listPeople("student")),
      ]).pipe(withAuthContext(session.session.id));

      return {
        lessons: lessons.map(serializeLesson),
        students: normalizeStudents(students),
      } as {
        lessons: ReturnType<typeof serializeLesson>[];
        students: User[];
      };
    }),
  ),
);

const getLessonNote = createServerFn({ method: "GET" })
  .validator(S.toStandardSchemaV1(S.Struct({ lessonId: S.String })))
  .handler(({ data }) =>
    runServerEffect(
      Effect.gen(function* () {
        const session = yield* Sessions.use((sessions) =>
          sessions.requireAdminSession(getCookie("session")),
        );
        const note = yield* Lessons.use((lessonService) =>
          lessonService.getLessonNote(data.lessonId).pipe(withAuthContext(session.session.id)),
        );
        return serializeLessonNote(note);
      }),
    ),
  );

/* ---------------------------------------------------------------------------
 * Route
 * --------------------------------------------------------------------------- */

export const Route = createFileRoute("/_authed/lessons")({
  beforeLoad: requireCapability("administer"),
  head: () => ({ meta: [{ title: "Lessons | DFG Portal" }] }),
  loader: () => getLessonsPageData(),
  component: LessonsPage,
  pendingComponent: () => <div>Loading...</div>,
});

/* ---------------------------------------------------------------------------
 * LessonsPage
 * --------------------------------------------------------------------------- */

function LessonsPage() {
  const router = useRouter();
  const { lessons, students } = Route.useLoaderData();

  const [formOpen, setFormOpen] = useState(false);
  const [cancelTarget, setCancelTarget] = useState<Lesson | null>(null);
  const [depositChoice, setDepositChoice] = useState<DepositChoice | null>(null);
  const [editTarget, setEditTarget] = useState<Lesson | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Lesson | null>(null);
  const [noteState, setNoteState] = useState<NoteEditorState>(null);

  // Build student lookup by id
  const studentMap = new Map<string, User>();
  students.forEach((s) => {
    studentMap.set(s.id, s);
  });

  const studentOptions = [
    { value: "", label: "Select student..." },
    ...students.map((s) => ({ value: s.id, label: s.name })),
  ];

  /* -- Mutations -- */

  const createLessonMutation = useMutation({
    mutationFn: (payload: {
      student_id: string;
      scheduled_at: Date;
      duration_minutes: number;
      location_type: LocationType;
    }) => Effect.runPromise(api.lessonsAdmin.createLesson({ payload })),
    onSettled: () => {
      void router.invalidate();
    },
  });

  const completeLessonMutation = useMutation({
    mutationFn: (id: string) =>
      Effect.runPromise(api.lessonsAdmin.completeLesson({ params: { id } })),
    onSettled: () => {
      void router.invalidate();
    },
  });

  // The held deposit the cancel returns, which staff refund to the card or give back as credit.
  const depositQuery = useQuery({
    queryKey: ["admin", "lesson-deposit", cancelTarget?.id],
    queryFn: () =>
      Effect.runPromise(api.lessonsAdmin.lessonDeposit({ params: { id: cancelTarget?.id ?? "" } })),
    enabled: cancelTarget !== null,
  });
  const heldDeposit = depositQuery.data?.deposit ?? null;

  const cancelLessonMutation = useMutation({
    mutationFn: ({ id, deposit }: { id: string; deposit: DepositChoice | null }) =>
      Effect.runPromise(
        api.lessonsAdmin.cancelLesson({
          params: { id },
          payload: deposit === null ? {} : { deposit },
        }),
      ),
    onSettled: () => {
      void router.invalidate();
    },
  });

  const updateLessonMutation = useMutation({
    mutationFn: (params: { id: string; payload: Record<string, unknown> }) =>
      Effect.runPromise(
        api.lessonsAdmin.updateLesson({
          params: { id: params.id },
          payload: params.payload,
        }),
      ),
    onSettled: () => {
      void router.invalidate();
    },
  });

  const deleteLessonMutation = useMutation({
    mutationFn: (id: string) =>
      Effect.runPromise(api.lessonsAdmin.deleteLesson({ params: { id } })),
    onSettled: () => {
      void router.invalidate();
    },
  });

  const upsertNoteMutation = useMutation({
    mutationFn: async (params: {
      lessonId: string;
      payload: {
        topics_covered?: string;
        homework?: string;
        progress_observations?: string;
        notes?: string;
        draft?: boolean;
      };
      publish: boolean;
    }) => {
      const data = await Effect.runPromise(
        api.lessonsAdmin.saveLessonNote({
          params: { id: params.lessonId },
          payload: params.payload,
        }),
      );
      if (params.publish) {
        const pubData = await Effect.runPromise(
          api.lessonsAdmin.publishLessonNote({
            params: { id: params.lessonId },
          }),
        );
        return { ...data, ...pubData };
      }
      return data;
    },
    onSuccess: () => {
      void router.invalidate();
    },
  });

  /* -- Handlers -- */

  const openNewLesson = () => {
    setFormOpen(true);
  };

  const openNoteEditor = async (lesson: Lesson) => {
    try {
      const data = await getLessonNote({ data: { lessonId: lesson.id } });

      setNoteState({
        lesson,
        topics: data.topics_covered ?? "",
        homework: data.homework ?? "",
        progress: data.progress_observations ?? "",
        notes: data.notes ?? "",
      });
    } catch (error) {
      if (!getErrorMessage(error, "").toLowerCase().includes("lesson note not found")) {
        return;
      }

      setNoteState({
        lesson,
        topics: "",
        homework: "",
        progress: "",
        notes: "",
      });
    }
  };

  const handleSaveNote = (draft: boolean, values: NoteFormValues): Promise<void> => {
    if (!noteState) return Promise.resolve();

    return upsertNoteMutation
      .mutateAsync({
        lessonId: noteState.lesson.id,
        payload: {
          topics_covered: values.topics_covered || undefined,
          homework: values.homework || undefined,
          progress_observations: values.progress_observations || undefined,
          notes: values.notes || undefined,
          draft,
        },
        publish: !draft,
      })
      .then(() => setNoteState(null));
  };

  return (
    <main data-testid="lessons" className="mx-auto max-w-275 px-5 pt-20 pb-16 md:px-8">
      <div className="mb-8 flex items-center justify-between">
        <h1 className="text-3xl font-bold tracking-tight">Lessons</h1>
        <Button data-testid="new-lesson" onClick={openNewLesson}>
          New Lesson
        </Button>
      </div>

      {lessons.length === 0 ? (
        <EmptyState
          message="No lessons scheduled yet."
          action={{ label: "New Lesson", onClick: openNewLesson }}
        />
      ) : (
        <div className="flex flex-col gap-3">
          {lessons.map((lesson) => {
            const student = studentMap.get(lesson.student_id);
            const studentName = student ? student.name : "Unknown Student";

            return (
              <LessonCard
                key={lesson.id}
                lesson={lesson}
                studentName={studentName}
                completePending={completeLessonMutation.isPending}
                onNotes={() => openNoteEditor(lesson)}
                onComplete={() => completeLessonMutation.mutate(lesson.id)}
                onCancel={() => setCancelTarget(lesson)}
                onEdit={() => setEditTarget(lesson)}
                onDelete={() => setDeleteTarget(lesson)}
              />
            );
          })}
        </div>
      )}

      {/* ---- New Lesson Modal ---- */}
      <NewLessonModal
        open={formOpen}
        onClose={() => setFormOpen(false)}
        studentOptions={studentOptions}
        onSubmit={async (value) => {
          await createLessonMutation.mutateAsync(value);
          setFormOpen(false);
        }}
      />

      {/* ---- Cancel Confirm Dialog ---- */}
      <ConfirmDialog
        open={cancelTarget !== null}
        title="Cancel Lesson"
        message={
          cancelTarget
            ? `Cancel the lesson with ${studentMap.get(cancelTarget.student_id)?.name ?? "this student"} on ${formatDateTime(cancelTarget.scheduled_at)}?`
            : ""
        }
        confirmLabel="Cancel Lesson"
        variant="danger"
        confirmDisabled={depositQuery.isPending || (heldDeposit !== null && depositChoice === null)}
        onConfirm={async () => {
          if (!cancelTarget) return;
          await cancelLessonMutation.mutateAsync({
            id: cancelTarget.id,
            deposit: heldDeposit === null ? null : depositChoice,
          });
          setCancelTarget(null);
          setDepositChoice(null);
        }}
        onCancel={() => {
          setCancelTarget(null);
          setDepositChoice(null);
        }}
      >
        {heldDeposit === null ? null : (
          <CancelDepositChoice
            amountCents={heldDeposit.amount_cents}
            paidByCard={heldDeposit.paid_by_card}
            value={depositChoice}
            onChange={setDepositChoice}
          />
        )}
      </ConfirmDialog>

      {/* ---- Edit Lesson Modal ---- */}
      {editTarget ? (
        <EditLessonModal
          open={editTarget !== null}
          onClose={() => setEditTarget(null)}
          lesson={editTarget}
          studentOptions={studentOptions}
          onSubmit={async (value) => {
            await updateLessonMutation.mutateAsync({ id: editTarget.id, payload: value });
            setEditTarget(null);
          }}
        />
      ) : null}

      {/* ---- Delete Confirm Dialog ---- */}
      <ConfirmDialog
        open={deleteTarget !== null}
        title="Delete Lesson"
        message={
          deleteTarget
            ? `Permanently delete the lesson with ${studentMap.get(deleteTarget.student_id)?.name ?? "this student"} on ${formatDateTime(deleteTarget.scheduled_at)}? This cannot be undone.`
            : ""
        }
        confirmLabel="Delete Forever"
        variant="danger"
        onConfirm={async () => {
          if (!deleteTarget) return;
          await deleteLessonMutation.mutateAsync(deleteTarget.id);
          setDeleteTarget(null);
        }}
        onCancel={() => setDeleteTarget(null)}
      />

      {/* ---- Lesson Notes Modal ---- */}
      <NoteEditorModal
        state={noteState}
        studentMap={studentMap}
        onClose={() => setNoteState(null)}
        onSave={handleSaveNote}
      />
    </main>
  );
}
