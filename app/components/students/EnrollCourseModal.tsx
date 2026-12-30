import { Effect } from "effect";
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { useForm } from "@tanstack/react-form";
import { api } from "../../lib/api.js";
import { requiredValidator } from "../../lib/validators.js";
import { fieldError } from "../../lib/form.js";
import { getErrorMessage } from "../../lib/errors.js";
import { Modal } from "../ui/Modal.js";
import { ComboBox } from "../ui/ComboBox.js";
import { Button } from "../ui/Button.js";

/**
 * Picks a course the student is not in yet and enrolls them, which admits a free member as a
 * student. Mounted only while open, so every open starts empty.
 */
export function EnrollCourseModal({
  studentId,
  courses,
  enrolledCourseIds,
  onClose,
  onEnrolled,
}: {
  studentId: string;
  courses: ReadonlyArray<{ id: string; title: string; instrument: string }>;
  enrolledCourseIds: ReadonlySet<string>;
  onClose: () => void;
  onEnrolled: () => void;
}) {
  const [courseId, setCourseId] = useState("");
  const available = courses.filter((c) => !enrolledCourseIds.has(c.id));

  const enroll = useMutation({
    mutationFn: (course_id: string) =>
      Effect.runPromise(api.coursesAdmin.enrollStudent({ params: { id: studentId }, payload: { course_id } })),
    onSettled: onEnrolled,
    onSuccess: onClose,
  });

  const form = useForm({
    defaultValues: { courseId },
    onSubmit: async ({ value }) => {
      enroll.mutate(value.courseId);
    },
  });

  return (
    <Modal open onClose={onClose} title="Enroll in Course">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void form.handleSubmit();
        }}
        data-testid="enroll-form"
        className="flex flex-col gap-4"
      >
        <form.Field name="courseId" validators={requiredValidator}>
          {(field) => (
            <ComboBox
              id="enroll-course"
              name="course_id"
              label="Course"
              options={available.map((c) => ({
                value: c.id,
                label: `${c.title} (${c.instrument})`,
              }))}
              required
              value={field.state.value}
              onChange={(value) => {
                field.handleChange(value);
                setCourseId(value);
              }}
              error={fieldError(field.state.meta.errors)}
            />
          )}
        </form.Field>
        {enroll.error ? (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            {getErrorMessage(enroll.error)}
          </p>
        ) : null}
        <div className="mt-2 flex justify-end gap-3">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={enroll.isPending || available.length === 0}>
            {enroll.isPending ? "Enrolling..." : "Enroll"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
