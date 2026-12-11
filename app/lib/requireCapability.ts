import type { QueryClient } from "@tanstack/react-query";
import { redirect } from "@tanstack/react-router";
import { roleCan, type Capability } from "./capabilities.js";
import { fetchAuthUser } from "./queries.js";

/**
 * `beforeLoad` for a page that needs a capability: a visitor without it goes to the dashboard
 * before the page's loader asks the server for data it would refuse.
 */
export function requireCapability(capability: Capability) {
  return async ({ context }: { context: { queryClient: QueryClient } }) => {
    const auth = await fetchAuthUser(context.queryClient);
    if (!roleCan(auth.user?.role, capability)) throw redirect({ to: "/dashboard" });
  };
}
