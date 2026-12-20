import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Effect } from "effect";
import { api } from "../../lib/api.js";
import { requireCapability } from "../../lib/requireCapability.js";
import { getErrorMessage } from "../../lib/errors.js";
import { forTeachers } from "../../forTeachersContent.js";
import { Main } from "../../components/ui/Container.js";
import { Button } from "../../components/ui/Button.js";
import { EmptyState } from "../../components/ui/EmptyState.js";

export const Route = createFileRoute("/_authed/beta-applications")({
  beforeLoad: requireCapability("administer"),
  head: () => ({ meta: [{ title: "Beta applications | DFG Portal" }] }),
  component: BetaApplicationsPage,
  pendingComponent: () => <Main className="text-muted">Loading...</Main>,
});

const applicationsQuery = {
  queryKey: ["beta-applications"],
  queryFn: () => Effect.runPromise(api.betaApplicationsAdmin.list()),
};

function BetaApplicationsPage() {
  const applications = useQuery(applicationsQuery);
  const queryClient = useQueryClient();
  const setAccepted = useMutation({
    mutationFn: (vars: { id: string; accepted: boolean }) =>
      Effect.runPromise(
        api.betaApplicationsAdmin.setAccepted({
          params: { id: vars.id },
          payload: { accepted: vars.accepted },
        }),
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: applicationsQuery.queryKey });
      void queryClient.invalidateQueries({ queryKey: ["beta-status"] });
    },
  });

  if (applications.isPending) return <Main className="text-muted">Loading...</Main>;
  if (applications.isError) {
    return (
      <Main>
        <p role="alert">
          {getErrorMessage(applications.error, "Applications could not be loaded.")}
        </p>
      </Main>
    );
  }

  const rows = applications.data;
  const accepted = rows.filter((row) => row.accepted).length;

  return (
    <Main data-testid="beta-applications">
      <h1 className="mb-2 text-3xl font-bold tracking-tight">Beta applications</h1>
      <p className="mb-8 text-muted" data-testid="beta-count">
        {rows.length} applications, {accepted} of {forTeachers.beta.spots} spots accepted.
      </p>
      {rows.length === 0 ? (
        <EmptyState message="No beta applications yet." />
      ) : (
        <ul className="space-y-4">
          {rows.map((row) => (
            <li
              key={row.id}
              data-testid="beta-application"
              className="flex flex-wrap items-start justify-between gap-4 rounded-xl border border-overlay/6 bg-card p-4"
            >
              <div className="space-y-1">
                <p className="font-semibold">
                  {row.name} ({row.email})
                </p>
                <p className="text-sm text-muted">
                  {row.teacher_count === 1 ? "Solo teacher" : `${row.teacher_count} teachers`} ·{" "}
                  {row.student_count} students · {row.instruments}
                </p>
                {row.current_tools ? <p className="text-sm">{row.current_tools}</p> : null}
                <p className="text-xs text-muted">{row.created_at.toLocaleString()}</p>
              </div>
              <Button
                variant={row.accepted ? "outline" : "primary"}
                disabled={setAccepted.isPending}
                onClick={() => setAccepted.mutate({ id: row.id, accepted: !row.accepted })}
              >
                {row.accepted ? "Accepted: undo" : "Accept"}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Main>
  );
}
