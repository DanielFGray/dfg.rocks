import { useEffect } from "react";
import { createFileRoute, Outlet, redirect, useLocation } from "@tanstack/react-router";
import { PushBanner } from "../components/PushBanner.js";
import { reportTabFocus } from "../lib/push.js";
import { PortalNav } from "../components/PortalNav.js";
import { useRealtimeSync } from "../lib/hooks/useRealtimeSync.js";
import { useAuth } from "../lib/hooks/useAuth.js";
import { normalizeLoginRedirect } from "../lib/loginRedirect.js";
import { fetchAuthUser } from "../lib/queries.js";

export const Route = createFileRoute("/_authed")({
  ssr: "data-only",
  beforeLoad: async ({ context, location }) => {
    const result = await fetchAuthUser(context.queryClient);

    if (!result.user) {
      throw redirect({
        to: "/login",
        search: { redirect: normalizeLoginRedirect(location.href) },
      });
    }
    // A student or parent who has not finished onboarding sees nothing else first.
    if (result.needsOnboarding && location.pathname !== "/onboarding") {
      throw redirect({ to: "/onboarding" });
    }
    if (!result.needsOnboarding && location.pathname === "/onboarding") {
      throw redirect({ to: "/dashboard" });
    }
  },
  component: AuthedLayout,
});

function AuthedLayout() {
  const { user, activeStudentId } = useAuth();
  const { pathname } = useLocation();
  const signedIn = Boolean(user);
  useRealtimeSync(signedIn, activeStudentId);
  // Tells the server whether this tab has focus. It depends on a boolean, not on `user`: each
  // refetch makes a new user object, which would restart the reports under a new tab id.
  useEffect(() => (signedIn ? reportTabFocus() : undefined), [signedIn]);
  const onboarding = pathname === "/onboarding";

  return (
    <>
      {onboarding ? null : <PortalNav />}
      {onboarding ? null : <PushBanner />}
      <Outlet />
    </>
  );
}
