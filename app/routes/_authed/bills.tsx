import { Outlet, createFileRoute } from "@tanstack/react-router";
import { useAuth } from "../../lib/hooks/useAuth.js";

export const Route = createFileRoute("/_authed/bills")({
  head: () => ({ meta: [{ title: "My bills | DFG Portal" }] }),
  component: MyBillsLayout,
});

function MyBillsLayout() {
  const { user, can } = useAuth();
  if (!can("payBills") || !user) return null;
  return <Outlet />;
}
