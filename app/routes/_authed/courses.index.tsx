import { Effect } from "effect";
import { useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { useAuth } from "../../lib/hooks/useAuth.js";
import { coursesQuery, fetchAuthUser } from "../../lib/queries.js";
import type { Course } from "../../../shared/schemas.js";
import { Button } from "../../components/ui/Button.js";
import { Card } from "../../components/ui/Card.js";
import { EmptyState } from "../../components/ui/EmptyState.js";
import { SubscribeCallout } from "../../components/subscriptions/SubscribeCallout.js";
import { ConfirmDialog } from "../../components/ui/ConfirmDialog.js";
import { CourseFormModal } from "../../components/CourseFormModal.js";
import { Main } from "../../components/ui/Container.js";

export const Route = createFileRoute("/_authed/courses/")({
  head: () => ({ meta: [{ title: "Courses | DFG Portal" }] }),
  loader: async ({ context }) => {
    const auth = await fetchAuthUser(context.queryClient);
    await context.queryClient.ensureQueryData(coursesQuery(auth.activeStudentId ?? undefined));
  },
  component: CoursesPage,
  pendingComponent: () => <Main className="text-muted">Loading...</Main>,
});

function CoursesPage() {
  const { can, activeStudentId } = useAuth();
  const canAdminister = can("administer");
  const { data: courses } = useSuspenseQuery(coursesQuery(activeStudentId ?? undefined));

  return canAdminister ? <AdminCourses courses={courses} /> : <StudentCourses courses={courses} />;
}

export function AdminCourses({ courses }: { courses: readonly Course[] }) {
  const queryClient = useQueryClient();

  const [courseFormOpen, setCourseFormOpen] = useState(false);
  const [editingCourse, setEditingCourse] = useState<Course | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Course | null>(null);

  const deleteCourseMutation = useMutation({
    mutationFn: (id: string) =>
      Effect.runPromise(api.coursesAdmin.deleteCourse({ params: { id } })),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["courses"] });
      void queryClient.invalidateQueries({ queryKey: ["admin", "courses"] });
      void queryClient.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });

  const openNewCourse = () => {
    setEditingCourse(null);
    setCourseFormOpen(true);
  };

  const openEditCourse = (c: Course) => () => {
    setEditingCourse(c);
    setCourseFormOpen(true);
  };

  const closeCourseForm = () => {
    setCourseFormOpen(false);
    setEditingCourse(null);
  };

  return (
    <Main data-testid="courses">
      <div className="mb-8 flex items-center justify-between">
        <h1 className="text-3xl font-bold tracking-tight">Courses</h1>
        <Button data-testid="new-course" onClick={openNewCourse}>
          New Course
        </Button>
      </div>

      {courses.length === 0 ? (
        <EmptyState
          message="No courses yet. Create your first course."
          action={{ label: "New Course", onClick: openNewCourse }}
        />
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(280px,1fr))] gap-3">
          {courses.map((c) => (
            <Card key={c.id}>
              <Link to="/courses/$id" params={{ id: c.id }} className="block no-underline">
                <div className="flex items-start justify-between">
                  <p className="font-medium text-primary">{c.title}</p>
                  <span className="ml-2 shrink-0 rounded-full bg-accent/12 px-2 py-0.5 text-xs font-semibold text-accent">
                    {c.instrument}
                  </span>
                </div>
              </Link>
              <div className="mt-4 flex gap-2 border-t border-overlay/6 pt-3">
                <Button variant="ghost" onClick={openEditCourse(c)} size="sm">
                  Edit
                </Button>
                <Button variant="ghost" onClick={() => setDeleteTarget(c)} size="sm" tone="danger">
                  Delete
                </Button>
              </div>
            </Card>
          ))}
        </div>
      )}

      <CourseFormModal
        open={courseFormOpen}
        onClose={closeCourseForm}
        course={editingCourse}
        onSuccess={() => {
          void queryClient.invalidateQueries({ queryKey: ["courses"] });
          void queryClient.invalidateQueries({ queryKey: ["admin", "courses"] });
          void queryClient.invalidateQueries({ queryKey: ["dashboard"] });
        }}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Delete Course"
        message={
          deleteTarget
            ? `Are you sure you want to delete "${deleteTarget.title}"? This action cannot be undone.`
            : ""
        }
        confirmLabel="Delete"
        variant="danger"
        onConfirm={async () => {
          if (!deleteTarget) return;
          await deleteCourseMutation.mutateAsync(deleteTarget.id);
          setDeleteTarget(null);
        }}
        onCancel={() => setDeleteTarget(null)}
      />
    </Main>
  );
}

export function StudentCourses({ courses }: { courses: readonly Course[] }) {
  return (
    <Main data-testid="courses">
      <div className="mb-8 flex items-center justify-between">
        <h1 className="text-3xl font-bold tracking-tight">My Courses</h1>
      </div>

      {courses.length === 0 ? (
        <SubscribeCallout message="You're not enrolled in any courses yet." />
      ) : (
        <div className="flex flex-col gap-2">
          {courses.map((c) => (
            <Link key={c.id} to="/courses/$id" params={{ id: c.id }} className="no-underline">
              <Card>
                <div className="flex items-center justify-between">
                  <span className="font-medium text-primary">{c.title}</span>
                  <span className="rounded-full bg-accent/12 px-2.5 py-0.5 text-sm font-semibold text-accent">
                    {c.instrument}
                  </span>
                </div>
              </Card>
            </Link>
          ))}
        </div>
      )}
    </Main>
  );
}
