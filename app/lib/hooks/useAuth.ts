import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { authUserQuery } from "../queries.js";
import type { AuthState } from "../auth.js";
import { roleCan, type CanFn } from "../capabilities.js";

export function useAuth(): AuthState & { can: CanFn } {
  const { data } = useSuspenseQuery(authUserQuery);

  return {
    user: data.user,
    can: (capability) => roleCan(data.user?.role, capability),
    needsOnboarding: data.needsOnboarding,
    isParent: data.isParent,
    isPayer: data.isPayer,
    familyStudents: data.familyStudents,
    activeStudentId: data.activeStudentId,
    activeStudent: data.activeStudent,
  };
}

/**
 * Whether someone is signed in, read without blocking the page on the answer.
 *
 * The answer is unknown until the auth query has run, so this returns null then and a boolean
 * after. A caller that must not block the page uses this; a caller that can wait uses useAuth.
 */
export function useIsSignedIn(): boolean | null {
  const { data } = useQuery(authUserQuery);

  return data ? data.user !== null : null;
}
