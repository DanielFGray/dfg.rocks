import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthState } from "./auth.js";
import type { AvailableSlots } from "../../shared/api/lessons.js";

const parentState: AuthState = {
  user: {
    id: "u1",
    username: "parent",
    name: "Parent",
    email: "parent@example.com",
    role: "parent",
    is_verified: true,
  },
  needsOnboarding: false,
  isParent: true,
  isPayer: true,
  familyStudents: [],
  activeStudentId: "s1",
  activeStudent: { id: "s1", username: "kid", name: "Kid" },
};

// getAuthUser is a server function that answers with JSON text.
const getAuthUser = vi.fn(async () => JSON.stringify(parentState));
vi.mock("./auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth.js")>()),
  getAuthUser: () => getAuthUser(),
}));

const getCourses = vi.fn(async () => []);
vi.mock("./serverQueries.js", () => ({
  getAssignmentsPageData: vi.fn(),
  getBookLessonSlots: vi.fn(),
  getCourseDetailData: vi.fn(),
  getCourses: () => getCourses(),
  getDashboardPageData: vi.fn(),
  getLessonsPageData: vi.fn(),
  getLibrary: vi.fn(),
  getMessagesPageData: vi.fn(),
  getMyLessonsPageData: vi.fn(),
  getPeoplePageData: vi.fn(),
  getSettingsPageData: vi.fn(),
  getStudentAssignments: vi.fn(),
  getSubmissionsPageData: vi.fn(),
}));

const { availableSlotsQuery, coursesQuery, fetchAuthUser, invalidateStudentQueries } =
  await import("./queries.js");

describe("auth query cache", () => {
  beforeEach(() => getAuthUser.mockClear());

  it("gives the route guard the decoded state on every navigation, not only the first", async () => {
    const queryClient = new QueryClient();

    const first = await fetchAuthUser(queryClient);
    const second = await fetchAuthUser(queryClient);

    expect(first.user?.id).toBe("u1");
    expect(second.user?.id).toBe("u1");
    expect(first.activeStudentId).toBe("s1");
    expect(second.activeStudentId).toBe("s1");
    expect(getAuthUser).toHaveBeenCalledTimes(1);
  });
});

describe("invalidateStudentQueries", () => {
  it("invalidates only the requested student's scoped keys and auth user", () => {
    const queryClient = new QueryClient();
    const s1Courses = coursesQuery("s1").queryKey;
    const s2Courses = coursesQuery("s2").queryKey;
    const s1Slots = availableSlotsQuery("2026-12-25", 60, "s1").queryKey;
    const s2Slots = availableSlotsQuery("2026-12-25", 60, "s2").queryKey;

    queryClient.setQueryData(s1Courses, []);
    queryClient.setQueryData(s2Courses, []);
    const noSlots: AvailableSlots = { _tag: "Slots", slots: [] };
    queryClient.setQueryData(s1Slots, noSlots);
    queryClient.setQueryData(s2Slots, noSlots);
    queryClient.setQueryData(["dashboard", "s1"], { kind: "student" });
    queryClient.setQueryData(["dashboard", "s2"], { kind: "student" });
    queryClient.setQueryData(["auth", "user"], parentState);

    invalidateStudentQueries(queryClient, "s1");

    expect(queryClient.getQueryState(s1Courses)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(s1Slots)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(["dashboard", "s1"])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(["auth", "user"])?.isInvalidated).toBe(true);

    expect(queryClient.getQueryState(s2Courses)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(s2Slots)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(["dashboard", "s2"])?.isInvalidated).toBe(false);
  });
});
