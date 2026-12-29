import { useEffect, type ReactNode } from "react";
import { useAuth } from "../lib/hooks/useAuth.js";
import { useRealtimeSync } from "../lib/hooks/useRealtimeSync.js";
import { reportTabFocus } from "../lib/push.js";
import { PortalNav } from "./PortalNav.js";
import { PushBanner } from "./PushBanner.js";

/**
 * What surrounds a signed-in person's page: the nav, the push banner, realtime sync and the tab
 * focus reports. `bare` keeps the sync and drops the nav and banner, as onboarding does.
 */
export function PortalShell({ bare = false, children }: { bare?: boolean; children: ReactNode }) {
  const { user, activeStudentId } = useAuth();
  const signedIn = Boolean(user);
  useRealtimeSync(signedIn, activeStudentId);
  // Tells the server whether this tab has focus. It depends on a boolean, not on `user`: each
  // refetch makes a new user object, which would restart the reports under a new tab id.
  useEffect(() => (signedIn ? reportTabFocus() : undefined), [signedIn]);

  return (
    <>
      {bare ? null : <PortalNav />}
      {bare ? null : <PushBanner />}
      {children}
    </>
  );
}
