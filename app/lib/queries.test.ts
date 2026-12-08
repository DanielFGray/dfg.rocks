import { QueryClient } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthState } from "./auth.js";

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

const { fetchAuthUser } = await import("./queries.js");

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
