import { Outlet, createFileRoute } from "@tanstack/react-router";
import { requireCapability } from "../../lib/requireCapability.js";
import { useAuth } from "../../lib/hooks/useAuth.js";

export const Route = createFileRoute("/_authed/billing")({
  beforeLoad: requireCapability("administer"),
  component: BillingLayout,
});

function BillingLayout() {
  const { can } = useAuth();
  const canAdminister = can("administer");
  if (!canAdminister) return null;
  return <Outlet />;
}
