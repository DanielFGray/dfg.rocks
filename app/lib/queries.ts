import { Effect } from "effect";
import { queryOptions, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api } from "./api.js";
import { getAuthUser, type AuthState } from "./auth.js";
import {
  getAssignmentsPageData,
  getBookLessonSlots,
  getCourseDetailData,
  getCourses,
  getDashboardPageData,
  getLessonsPageData,
  getLibrary,
  getMessagesPageData,
  getMyLessonsPageData,
  getFreeMembersPageData,
  getPeoplePageData,
  getSettingsPageData,
  getStudentAssignments,
  getSubmissionsPageData,
} from "./serverQueries.js";
import type { CreatePracticeTakePayload } from "../../shared/api/practice.js";
import type { LessonLength } from "../../shared/schemas.js";

export const authUserQuery = queryOptions({
  queryKey: ["auth", "user"],
  queryFn: () => getAuthUser(),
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
    queryClient.invalidateQueries({ queryKey: ["my-lessons", studentId] });
    queryClient.invalidateQueries({ queryKey: ["dashboard", studentId] });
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
    queryClient.invalidateQueries({ queryKey: ["my-lessons"], exact: false });
    queryClient.invalidateQueries({ queryKey: ["dashboard"], exact: false });
    queryClient.invalidateQueries({ queryKey: ["available-slots"], exact: false });
  }

  // Also invalidate auth user to refresh activeStudentId in UI
  queryClient.invalidateQueries({ queryKey: ["auth", "user"] });
}

/**
 * Invalidate all queries that depend on the list of accounts or their roles.
 * No realtime channel covers account creation or role changes, so every mutation
 * that creates an account or changes a role calls this.
 */
export function invalidateAccountQueries(queryClient: QueryClient) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: ["admin", "people"] }),
    queryClient.invalidateQueries({ queryKey: ["admin-lessons"] }),
    queryClient.invalidateQueries({ queryKey: ["assignments"] }),
    queryClient.invalidateQueries({ queryKey: ["courses"] }),
    queryClient.invalidateQueries({ queryKey: ["dashboard"] }),
  ]);
}

/**
 * Invalidate all queries that hold family lists (People and Submissions invite modals).
 */
export function invalidateFamilyQueries(queryClient: QueryClient) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: ["admin", "people"] }),
    queryClient.invalidateQueries({ queryKey: ["admin", "submissions"] }),
  ]);
}

// ---- Admin / staff queries ----

export const peoplePageQuery = queryOptions({
  queryKey: ["admin", "people"],
  queryFn: () => getPeoplePageData(),
});

/** The free-members view; sits under ["admin", "people"], so an admission marks it stale too. */
export const freeMembersQuery = queryOptions({
  queryKey: ["admin", "people", "free"],
  queryFn: () => getFreeMembersPageData(),
});

export const adminCoursesQuery = queryOptions({
  queryKey: ["admin", "courses"],
  queryFn: () => Effect.runPromise(api.coursesAdmin.courses()),
});

export const adminLessonsQuery = queryOptions({
  queryKey: ["admin-lessons"],
  queryFn: () => getLessonsPageData(),
});

export const adminSubmissionsQuery = queryOptions({
  queryKey: ["admin", "submissions"],
  queryFn: () => getSubmissionsPageData(),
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
  queryFn: () => getLibrary(),
});

export function messagesQuery(studentId?: string) {
  return queryOptions({
    queryKey: ["messages", studentId],
    queryFn: () => getMessagesPageData(),
  });
}

export function assignmentsPageQuery(studentId?: string) {
  return queryOptions({
    queryKey: ["assignments", studentId],
    queryFn: () => getAssignmentsPageData(),
  });
}

export function myAssignmentsQuery(studentId?: string) {
  return queryOptions({
    queryKey: ["assignments", studentId, "list"],
    queryFn: () => getStudentAssignments(),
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
    queryFn: () => getCourses(),
  });
}

export const courseDetailPageQuery = (id: string) =>
  queryOptions({
    queryKey: ["courses", id],
    queryFn: () => getCourseDetailData({ data: { courseId: id } }),
  });

export function myLessonsQuery(studentId?: string) {
  return queryOptions({
    queryKey: ["my-lessons", studentId],
    queryFn: () => getMyLessonsPageData(),
  });
}

export function dashboardQuery(studentId?: string) {
  return queryOptions({
    queryKey: ["dashboard", studentId],
    queryFn: () => getDashboardPageData(),
    staleTime: 5_000,
  });
}

export const settingsQuery = queryOptions({
  queryKey: ["settings"],
  queryFn: () => getSettingsPageData(),
});

export const availableSlotsQuery = (date: string, duration: LessonLength, studentId?: string) =>
  queryOptions({
    queryKey: ["available-slots", date, studentId, duration],
    queryFn: () => getBookLessonSlots({ data: { date, minutes: duration } }),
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
