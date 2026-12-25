import { Effect } from "effect";
import { queryOptions, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api } from "./api.js";
import { decodeAuthState, getAuthUser, type AuthState } from "./auth.js";
import type { CreatePracticeTakePayload } from "../../shared/api/practice.js";
import { todayRange, weekRange } from "../../shared/dateRanges.js";

// The server function returns JSON text; the cache holds the decoded state, so code that reads
// the cache directly (getQueryData) gets the same AuthState that useQuery does.
export const authUserQuery = queryOptions({
  queryKey: ["auth", "user"],
  queryFn: async () => decodeAuthState(await getAuthUser()),
  staleTime: 5_000,
});

export function fetchAuthUser(queryClient: QueryClient): Promise<AuthState> {
  return queryClient.ensureQueryData(authUserQuery);
}

/**
 * Invalidate all queries that depend on the active student identity.
 * Call this after switching active student to ensure fresh data for the new student.
 */
export function invalidateStudentQueries(queryClient: QueryClient, studentId?: string) {
  const prefix = studentId ? ["messages", studentId] : ["messages"];
  queryClient.invalidateQueries({ queryKey: prefix, exact: false });

  if (studentId) {
    queryClient.invalidateQueries({ queryKey: ["assignments", studentId] });
    queryClient.invalidateQueries({ queryKey: ["practice-logs", studentId] });
    queryClient.invalidateQueries({ queryKey: ["practice-takes", studentId] });
    queryClient.invalidateQueries({ queryKey: ["courses", studentId] });
    queryClient.invalidateQueries({ queryKey: ["my-lessons", "scheduled", studentId] });
    queryClient.invalidateQueries({ queryKey: ["my-lessons", studentId] });
    queryClient.invalidateQueries({ queryKey: ["my-lesson-notes", studentId] });
    // available-slots uses date as second param, so invalidate all dates for this student
    queryClient.invalidateQueries({
      queryKey: ["available-slots"],
      exact: false,
      predicate: (query) => {
        const key = query.queryKey;
        return key[0] === "available-slots" && key[2] === studentId;
      },
    });
  } else {
    // Invalidate all student-scoped variants
    queryClient.invalidateQueries({ queryKey: ["assignments"], exact: false });
    queryClient.invalidateQueries({ queryKey: ["practice-logs"], exact: false });
    queryClient.invalidateQueries({ queryKey: ["practice-takes"], exact: false });
    queryClient.invalidateQueries({ queryKey: ["courses"], exact: false });
    queryClient.invalidateQueries({ queryKey: ["my-lessons", "scheduled"], exact: false });
    queryClient.invalidateQueries({ queryKey: ["my-lessons"], exact: false });
    queryClient.invalidateQueries({ queryKey: ["my-lesson-notes"], exact: false });
    queryClient.invalidateQueries({ queryKey: ["available-slots"], exact: false });
  }

  // Also invalidate auth user to refresh activeStudentId in UI
  queryClient.invalidateQueries({ queryKey: ["auth", "user"] });
}

// ---- Admin queries ----

export const adminPeopleQuery = queryOptions({
  queryKey: ["admin", "people"],
  queryFn: () => Effect.runPromise(api.peopleStaff.people()),
});

export const adminCoursesQuery = queryOptions({
  queryKey: ["admin", "courses"],
  queryFn: () => Effect.runPromise(api.coursesAdmin.courses()),
});

export const adminFamiliesQuery = queryOptions({
  queryKey: ["admin", "families"],
  queryFn: () => Effect.runPromise(api.familiesAdmin.families()),
});

export const adminLessonsQuery = queryOptions({
  queryKey: ["admin-lessons"],
  queryFn: () => Effect.runPromise(api.lessonsAdmin.lessons({ query: {} })),
});

export const adminTodayLessonsQuery = (instant?: Date) => {
  const range = todayRange(instant);
  const from = range.from.toISOString();
  const to = range.to.toISOString();
  return queryOptions({
    queryKey: ["admin", "lessons", "today", from, to],
    queryFn: () =>
      Effect.runPromise(
        api.lessonsAdmin.lessons({
          query: { from, to },
        }),
      ),
  });
};

export const adminWeekLessonsQuery = (instant?: Date) => {
  const range = weekRange(instant);
  const from = range.from.toISOString();
  const to = range.to.toISOString();
  return queryOptions({
    queryKey: ["admin", "lessons", "week", from, to],
    queryFn: () => Effect.runPromise(api.lessonsAdmin.lessons({ query: { from, to } })),
  });
};

export const adminSubmissionsQuery = queryOptions({
  queryKey: ["admin", "submissions"],
  queryFn: () => Effect.runPromise(api.practiceAdmin.submissions({ query: {} })),
});

export const courseStudentsQuery = (id: string) =>
  queryOptions({
    queryKey: ["admin", "courses", id, "students"],
    queryFn: () => Effect.runPromise(api.coursesAdmin.courseStudents({ params: { id } })),
  });

export const personDetailQuery = (id: string) =>
  queryOptions({
    queryKey: ["admin", "people", id],
    queryFn: () => Effect.runPromise(api.peopleStaff.person({ params: { id } })),
  });

/**
 * Every student with their assignments, for the staff assignments page. It sits under
 * ["admin", "people"], so a change on a person's page marks it stale, and outside
 * ["assignments"], so a realtime event does not reload every student.
 */
export const studentAssignmentsQuery = queryOptions({
  queryKey: ["admin", "people", "assignments"],
  queryFn: () => Effect.runPromise(api.materials.studentAssignments({ query: {} })),
});

/** Reads one student again and puts them in place of their entry in the list above. */
export async function refreshStudentAssignments(queryClient: QueryClient, studentId: string) {
  const [fresh] = await Effect.runPromise(
    api.materials.studentAssignments({ query: { student_id: studentId } }),
  );
  await queryClient.cancelQueries({ queryKey: studentAssignmentsQuery.queryKey });
  queryClient.setQueryData(studentAssignmentsQuery.queryKey, (students) =>
    students?.flatMap((student) =>
      student.id === studentId ? (fresh ? [fresh] : []) : [student],
    ),
  );
  // That student's own page reads the same assignments.
  await queryClient.invalidateQueries({ queryKey: personDetailQuery(studentId).queryKey });
}

// ---- Shared / student queries ----

export const libraryQuery = queryOptions({
  queryKey: ["library"],
  queryFn: () => Effect.runPromise(api.materials.library({ query: {} })),
});

export function messagesQuery(studentId?: string) {
  return queryOptions({
    queryKey: ["messages", studentId],
    queryFn: () => Effect.runPromise(api.messages.messages({ query: {} })),
  });
}

export function assignmentsQuery(studentId?: string) {
  return queryOptions({
    queryKey: ["assignments", studentId],
    queryFn: () => Effect.runPromise(api.materials.assignments()),
  });
}

export function practiceLogsQuery(studentId?: string) {
  return queryOptions({
    queryKey: ["practice-logs", studentId],
    queryFn: () => Effect.runPromise(api.practice.practiceLogs({ query: {} })),
  });
}

/** A student's saved click takes for one score. Always scoped to a student: unscoped, the API also returns family members' (or, for staff, every student's) takes. */
export function practiceTakesQuery(materialId: string, studentId: string) {
  return queryOptions({
    queryKey: ["practice-takes", studentId, materialId],
    queryFn: () =>
      Effect.runPromise(
        api.practice.practiceTakes({ query: { material_id: materialId, student_id: studentId } }),
      ),
  });
}

/** Saves a take for the signed-in student; callers invalidate ["practice-takes"]. */
export function savePracticeTake(payload: typeof CreatePracticeTakePayload.Type) {
  return Effect.runPromise(api.practice.createPracticeTake({ payload }));
}

export function coursesQuery(studentId?: string) {
  return queryOptions({
    queryKey: ["courses", studentId],
    queryFn: () => Effect.runPromise(api.courses.courses()),
  });
}

export const courseDetailQuery = (id: string) =>
  queryOptions({
    queryKey: ["courses", id],
    queryFn: () => Effect.runPromise(api.courses.courseById({ params: { id } })),
  });

export function scheduledLessonsQuery(studentId?: string) {
  return queryOptions({
    queryKey: ["my-lessons", "scheduled", studentId],
    queryFn: () =>
      Effect.runPromise(api.lessons.myLessons({ query: { status: "scheduled", limit: 5 } })),
  });
}

export function myLessonsQuery(studentId?: string) {
  return queryOptions({
    queryKey: ["my-lessons", studentId],
    queryFn: () => Effect.runPromise(api.lessons.myLessons({ query: {} })),
  });
}

export function myLessonNotesQuery(studentId?: string) {
  return queryOptions({
    queryKey: ["my-lesson-notes", studentId],
    queryFn: () => Effect.runPromise(api.lessons.myLessonNotesList({ query: { limit: 100 } })),
  });
}

export const myEmailsQuery = queryOptions({
  queryKey: ["my-emails"],
  queryFn: () => Effect.runPromise(api.accounts.myEmails()),
});

export const gcalStatusQuery = queryOptions({
  queryKey: ["gcal-status"],
  queryFn: () => Effect.runPromise(api.calendarAdmin.gcalStatus()),
});

export const workingHoursQuery = queryOptions({
  queryKey: ["working-hours"],
  queryFn: () => Effect.runPromise(api.lessonsAdmin.workingHours()),
});

export const availableSlotsQuery = (date: string, studentId?: string) =>
  queryOptions({
    queryKey: ["available-slots", date, studentId],
    queryFn: () =>
      Effect.runPromise(api.lessons.availableSlots({ query: { date, days: 7, duration: 60 } })),
  });

export function useSwitchActiveStudent() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (studentId: string) =>
      Effect.runPromise(
        api.accounts.switchActiveStudent({
          payload: { student_id: studentId },
        }),
      ),
    onSuccess: (_data, studentId) => {
      invalidateStudentQueries(queryClient, studentId);
    },
  });
}
