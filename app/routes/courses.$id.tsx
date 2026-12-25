import { Effect } from "effect";
import { useEffect, useState } from "react";
import {
  createFileRoute,
  Link,
  notFound,
  redirect,
  useLocation,
  useNavigate,
} from "@tanstack/react-router";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useForm } from "@tanstack/react-form";
import { api } from "../lib/api.js";
import { useAuth } from "../lib/hooks/useAuth.js";
import { authUserQuery, courseDetailPageQuery } from "../lib/queries.js";
import type { CourseDetailLoaded } from "../lib/serverQueries.js";
import { requiredValidator } from "../lib/validators.js";
import { fieldError } from "../lib/form.js";
import type { Module, ModuleWithMaterials, User } from "../../shared/schemas.js";
import { PortalNav } from "../components/PortalNav.js";
import { CourseFormModal } from "../components/CourseFormModal.js";
import { ModuleCard } from "../components/courses/ModuleCard.js";
import { EnrolledStudents } from "../components/courses/EnrolledStudents.js";
import { Button } from "../components/ui/Button.js";
import { ComboBox } from "../components/ui/ComboBox.js";
import { Modal } from "../components/ui/Modal.js";
import { ConfirmDialog } from "../components/ui/ConfirmDialog.js";
import { EmptyState } from "../components/ui/EmptyState.js";
import { Input } from "../components/ui/Input.js";
import { Main } from "../components/ui/Container.js";
import { SubscribeCallout } from "../components/subscriptions/SubscribeCallout.js";
import { normalizeLoginRedirect } from "../lib/loginRedirect.js";

/* ---------------------------------------------------------------------------
 * Route
 * --------------------------------------------------------------------------- */

// This route sits outside the sign-in gate so a visitor can read a public course. Its loader sends
// a visitor to sign in for any other course. The page renders on the client, where the signed-in
// account is read, as the gated routes do.
export const Route = createFileRoute("/courses/$id")({
  ssr: "data-only",
  head: () => ({ meta: [{ title: "Course Detail | DFG Portal" }] }),
  loader: async ({ params, location, context }) => {
    const data = await context.queryClient.ensureQueryData(courseDetailPageQuery(params.id));
    if (data.kind === "missing") throw notFound();
    if (data.kind === "sign-in") {
      // Drop both the stale signed-in auth state and the cached "sign-in" course so /login does
      // not bounce straight back here and the course loads fresh after signing in.
      context.queryClient.removeQueries({ queryKey: authUserQuery.queryKey });
      context.queryClient.removeQueries({ queryKey: courseDetailPageQuery(params.id).queryKey });
      throw redirect({
        to: "/login",
        search: { redirect: normalizeLoginRedirect(location.href) },
      });
    }
  },
  component: CourseDetailPage,
  pendingComponent: () => <div>Loading...</div>,
});

function CourseDetailPage() {
  const { id } = Route.useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const { data } = useSuspenseQuery(courseDetailPageQuery(id));
  useEffect(() => {
    if (data.kind === "sign-in") {
      queryClient.removeQueries({ queryKey: authUserQuery.queryKey });
      queryClient.removeQueries({ queryKey: courseDetailPageQuery(id).queryKey });
      void navigate({
        to: "/login",
        search: { redirect: normalizeLoginRedirect(location.href) },
      });
    }
  }, [data.kind, id, location.href, navigate, queryClient]);
  if (data.kind === "missing") {
    return (
      <>
        <PortalNav />
        <Main data-testid="course-missing">
          <h1 className="mb-8 text-3xl font-bold tracking-tight">Course not found</h1>
          <Link to="/courses" className="text-sm text-accent hover:underline">
            &larr; Courses
          </Link>
        </Main>
      </>
    );
  }
  if (data.kind === "sign-in") return null;
  // The portal navigation is for an account; a visitor reads the course alone.
  if (data.kind === "locked") {
    return (
      <>
        <PortalNav />
        <Main data-testid="course-locked">
          <h1 className="mb-8 text-3xl font-bold tracking-tight">Course</h1>
          <SubscribeCallout message="This course is part of a subscription." />
        </Main>
      </>
    );
  }
  return (
    <>
      {data.signedIn ? <PortalNav /> : null}
      <CourseDetailView
        signedIn={data.signedIn}
        course={data.course}
        enrolledStudents={data.enrolledStudents}
        allStudents={data.allStudents}
      />
    </>
  );
}

function CourseDetailView({
  signedIn,
  course,
  enrolledStudents,
  allStudents,
}: Omit<CourseDetailLoaded, "kind">) {
  const { id } = Route.useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { can } = useAuth();
  const canAdminister = can("administer");
  const invalidateCourse = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["courses"] }),
      queryClient.invalidateQueries({ queryKey: ["admin", "courses"] }),
      queryClient.invalidateQueries({ queryKey: ["dashboard"] }),
    ]);
  };

  const enrolledIds = new Set((enrolledStudents ?? []).map((s: User) => s.id));
  const availableStudents = (allStudents ?? []).filter((s: User) => !enrolledIds.has(s.id));

  const enrollStudentOptions = [
    { value: "", label: "Select a student..." },
    ...availableStudents.map((s: User) => ({
      value: s.id,
      label: `${s.name} (@${s.username})`,
    })),
  ];

  // ---- Modal state ----
  const [editCourseOpen, setEditCourseOpen] = useState(false);
  const [addModuleOpen, setAddModuleOpen] = useState(false);
  const [deleteModuleTarget, setDeleteModuleTarget] = useState<Module | null>(null);
  const [enrollStudentOpen, setEnrollStudentOpen] = useState(false);
  const [unenrollStudentTarget, setUnenrollStudentTarget] = useState<User | null>(null);

  // ---- Mutations ----
  const createModuleMutation = useMutation({
    mutationFn: (payload: { title: string }) =>
      Effect.runPromise(api.coursesAdmin.createModule({ params: { id }, payload })),
    onSuccess: async (data) => {
      await queryClient.invalidateQueries({ queryKey: ["courses", id] });
      void navigate({
        to: "/courses/$courseId/modules/$moduleId/edit",
        params: { courseId: id, moduleId: data.id },
      });
    },
  });

  const deleteModuleMutation = useMutation({
    mutationFn: (moduleId: string) =>
      Effect.runPromise(api.coursesAdmin.deleteModule({ params: { id: moduleId } })),
    onSettled: invalidateCourse,
  });

  const enrollStudentMutation = useMutation({
    mutationFn: (studentId: string) =>
      Effect.runPromise(
        api.coursesAdmin.enrollStudent({
          params: { id: studentId },
          payload: { course_id: id },
        }),
      ),
    onSettled: invalidateCourse,
  });

  const unenrollStudentMutation = useMutation({
    mutationFn: (studentId: string) =>
      Effect.runPromise(
        api.coursesAdmin.unenrollStudent({
          params: { id: studentId, courseId: id },
        }),
      ),
    onSettled: invalidateCourse,
  });

  // ---- Forms ----
  const enrollForm = useForm({
    defaultValues: { student_id: "" },
    onSubmit: async ({ value }) => {
      if (!value.student_id) return;
      enrollStudentMutation.mutate(value.student_id, {
        onSuccess: () => setEnrollStudentOpen(false),
      });
    },
  });

  const addModuleForm = useForm({
    defaultValues: { title: "" },
    onSubmit: async ({ value }) => {
      createModuleMutation.mutate({ title: value.title });
    },
  });

  // ---- Edit Course handlers ----
  const openEditCourse = () => setEditCourseOpen(true);
  const closeEditCourse = () => setEditCourseOpen(false);

  // ---- Add Module handlers ----
  const openAddModule = () => {
    addModuleForm.reset({ title: "" });
    setAddModuleOpen(true);
  };
  const closeAddModule = () => setAddModuleOpen(false);

  // ---- Delete module handlers ----
  const openDeleteModule = (mod: Module) => setDeleteModuleTarget(mod);
  const closeDeleteModule = () => setDeleteModuleTarget(null);

  const confirmDeleteModule = async () => {
    if (!deleteModuleTarget) return;
    await deleteModuleMutation.mutateAsync(deleteModuleTarget.id);
    setDeleteModuleTarget(null);
  };

  // ---- Enroll/unenroll handlers ----
  const openEnrollStudent = () => {
    enrollForm.reset({ student_id: "" });
    setEnrollStudentOpen(true);
  };
  const closeEnrollStudent = () => setEnrollStudentOpen(false);

  const cancelUnenrollStudent = () => setUnenrollStudentTarget(null);

  const confirmUnenrollStudent = async () => {
    if (!unenrollStudentTarget) return;
    await unenrollStudentMutation.mutateAsync(unenrollStudentTarget.id);
    setUnenrollStudentTarget(null);
  };

  return (
    <main className="mx-auto max-w-[900px] px-5 pt-20 pb-16 md:px-8">
      {/* ---- Back link + title ---- */}
      <div className="mb-8">
        {signedIn ? (
          <div className="mb-2 flex items-center gap-3">
            <Link
              to="/courses"
              className="text-sm text-muted no-underline transition-colors hover:text-primary"
            >
              &larr; Courses
            </Link>
          </div>
        ) : null}
        <div className="flex items-center gap-4">
          <h1 className="text-3xl font-bold tracking-tight">{course.title}</h1>
          {canAdminister ? (
            <Button variant="ghost" onClick={openEditCourse} data-testid="edit-course" size="sm">
              Edit Course
            </Button>
          ) : null}
        </div>
        <p className="mt-2 text-muted">
          <span className="font-medium text-accent">{course.instrument}</span> &mdash;{" "}
          {course.description}
        </p>
      </div>

      {/* ---- Admin: Add Module button ---- */}
      {canAdminister ? (
        <div className="mb-6 flex justify-end">
          <Button variant="outline" onClick={openAddModule} data-testid="add-module">
            + Add Module
          </Button>
        </div>
      ) : null}

      {/* ---- Modules list ---- */}
      {course.modules.length === 0 ? (
        canAdminister ? (
          <EmptyState
            message="No modules yet."
            action={{ label: "Add Module", onClick: openAddModule }}
          />
        ) : (
          <p className="py-8 text-center text-muted">No modules yet.</p>
        )
      ) : (
        <div className="-mx-5 flex flex-col gap-5 md:mx-0">
          {course.modules.map((mod: ModuleWithMaterials) => (
            <ModuleCard
              key={mod.id}
              mod={mod}
              courseId={id}
              isAdmin={canAdminister}
              onDelete={openDeleteModule}
            />
          ))}
        </div>
      )}

      {/* ---- Enrolled Students (admin) ---- */}
      {canAdminister ? (
        <EnrolledStudents
          enrolledStudents={enrolledStudents ? [...enrolledStudents] : []}
          availableStudents={availableStudents}
          onEnroll={openEnrollStudent}
          onUnenroll={(s) => setUnenrollStudentTarget(s)}
        />
      ) : null}

      {/* ---- Enroll Student Modal ---- */}
      {canAdminister ? (
        <Modal open={enrollStudentOpen} onClose={closeEnrollStudent} title="Enroll Student">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              enrollForm.handleSubmit();
            }}
            data-testid="enroll-student-form"
            className="flex flex-col gap-4"
          >
            <enrollForm.Field name="student_id" validators={requiredValidator}>
              {(field) => (
                <ComboBox
                  id="enroll-student-select"
                  name="student_id"
                  label="Student"
                  options={enrollStudentOptions.filter((o) => o.value !== "")}
                  value={field.state.value}
                  onChange={(v) => field.handleChange(v)}
                  onBlur={() => field.handleBlur()}
                  error={fieldError(field.state.meta.errors)}
                />
              )}
            </enrollForm.Field>
            <div className="mt-2 flex justify-end gap-3">
              <Button variant="ghost" onClick={closeEnrollStudent}>
                Cancel
              </Button>
              <Button type="submit">Enroll</Button>
            </div>
          </form>
        </Modal>
      ) : null}

      {/* ---- Unenroll Student Confirm ---- */}
      {canAdminister ? (
        <ConfirmDialog
          open={unenrollStudentTarget !== null}
          title="Unenroll Student"
          message={
            unenrollStudentTarget ? `Remove ${unenrollStudentTarget.name} from this course?` : ""
          }
          confirmLabel="Unenroll"
          variant="danger"
          onConfirm={confirmUnenrollStudent}
          onCancel={cancelUnenrollStudent}
        />
      ) : null}

      {/* ---- Edit Course Modal ---- */}
      {canAdminister ? (
        <CourseFormModal
          open={editCourseOpen}
          onClose={closeEditCourse}
          course={course}
          onSuccess={invalidateCourse}
        />
      ) : null}

      {/* ---- Add Module Modal ---- */}
      {canAdminister ? (
        <Modal open={addModuleOpen} onClose={closeAddModule} title="Add Module">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              addModuleForm.handleSubmit();
            }}
            data-testid="module-form"
            className="flex flex-col gap-5"
          >
            <addModuleForm.Field name="title" validators={requiredValidator}>
              {(field) => (
                <Input
                  id="module-title"
                  name="title"
                  label="Title"
                  value={field.state.value}
                  onChange={(v) => field.handleChange(v)}
                  onBlur={() => field.handleBlur()}
                  error={fieldError(field.state.meta.errors)}
                  placeholder="Module title"
                />
              )}
            </addModuleForm.Field>
            <div className="mt-2 flex justify-end gap-3">
              <Button variant="ghost" onClick={closeAddModule}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={createModuleMutation.isPending}>
                {createModuleMutation.isPending ? "Creating..." : "Create & Edit"}
              </Button>
            </div>
          </form>
        </Modal>
      ) : null}

      {/* ---- Delete Module Confirm Dialog ---- */}
      {canAdminister ? (
        <ConfirmDialog
          open={deleteModuleTarget !== null}
          onConfirm={confirmDeleteModule}
          onCancel={closeDeleteModule}
          title="Delete Module"
          message={
            deleteModuleTarget
              ? `Are you sure you want to delete "${deleteModuleTarget.title}"? This cannot be undone.`
              : ""
          }
          confirmLabel="Delete"
          variant="danger"
        />
      ) : null}
    </main>
  );
}
