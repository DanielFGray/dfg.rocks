import { Outlet, createFileRoute } from "@tanstack/react-router";
import { requireCapability } from "../../lib/requireCapability.js";

export const Route = createFileRoute("/_authed/assignments")({
  beforeLoad: requireCapability("useProgram"),
  component: AssignmentsLayout,
});

function AssignmentsLayout() {
  return <Outlet />;
}
