import type { QueryClient } from "@tanstack/react-query";
import { redirect } from "@tanstack/react-router";
import { userCan, type Capability } from "./capabilities.js";
import { fetchAuthUser } from "./queries.js";

/**
 * `beforeLoad` for a page that needs a capability: a visitor without it goes to the dashboard
 * before the page's loader asks the server for data it would refuse.
 */
export function requireCapability(capability: Capability) {
  return async ({ context }: { context: { queryClient: QueryClient } }) => {
    const auth = await fetchAuthUser(context.queryClient);
    if (!userCan(auth.user, capability)) throw redirect({ to: "/dashboard" });
  };
}
