import { Outlet, createFileRoute } from "@tanstack/react-router";
import { requireCapability } from "../../lib/requireCapability.js";

export const Route = createFileRoute("/_authed/bills")({
  head: () => ({ meta: [{ title: "My bills | DFG Portal" }] }),
  beforeLoad: requireCapability("payBills"),
  component: Outlet,
});
