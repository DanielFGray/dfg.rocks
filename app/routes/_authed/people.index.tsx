import { useState, useMemo } from "react";
import { Effect } from "effect";
import { createFileRoute, Link } from "@tanstack/react-router";
import { requireCapability } from "../../lib/requireCapability.js";
import { useAuth } from "../../lib/hooks/useAuth.js";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { getErrorMessage } from "../../lib/errors.js";
import { personMatchesSearch } from "../../lib/personSearch.js";
import type { Family } from "../../../shared/schemas.js";
import {
  adminCoursesQuery,
  freeMembersQuery,
  invalidateAccountQueries,
  invalidateFamilyQueries,
  peoplePageQuery,
} from "../../lib/queries.js";
import { Button } from "../../components/ui/Button.js";
import { Card } from "../../components/ui/Card.js";
import { Select } from "../../components/ui/Select.js";
import { EmptyState } from "../../components/ui/EmptyState.js";
import { SearchField } from "../../components/ui/SearchField.js";
import { QrInviteModal } from "../../components/students/QrInviteModal.js";
import { InviteAccountModal } from "../../components/students/InviteAccountModal.js";
import { PendingInvitations } from "../../components/students/PendingInvitations.js";
import { CreateFamilyModal } from "../../components/students/CreateFamilyModal.js";
import { FreeMembersList } from "../../components/students/FreeMembersList.js";

/* ---------------------------------------------------------------------------
 * Route
 * --------------------------------------------------------------------------- */

export const Route = createFileRoute("/_authed/people/")({
  beforeLoad: requireCapability("viewPeople"),
  head: () => ({ meta: [{ title: "People | DFG Portal" }] }),
  loader: ({ context }) => context.queryClient.ensureQueryData(peoplePageQuery),
  component: PeoplePage,
  pendingComponent: () => <div>Loading...</div>,
});

const ROLE_FILTER_OPTIONS = [
  { value: "all", label: "All roles" },
  { value: "student", label: "Students" },
  { value: "parent", label: "Parents" },
  { value: "teacher", label: "Teachers" },
  { value: "admin", label: "Admins" },
  { value: "free", label: "Free members" },
];

function PeoplePage() {
  const queryClient = useQueryClient();
  const {
    data: { people, families, pendingInvitations },
  } = useSuspenseQuery(peoplePageQuery);
  const { can } = useAuth();
  const canAdminister = can("administer");

  const [formOpen, setFormOpen] = useState(false);
  const [invited, setInvited] = useState<string | null>(null);
  const [qrOpen, setQrOpen] = useState(false);
  const [createFamilyOpen, setCreateFamilyOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [roleFilter, setRoleFilter] = useState("all");

  const refreshAccounts = () => {
    void invalidateAccountQueries(queryClient);
  };

  // The free view fetches its own rows and does not read this list, so the filter runs only for
  // the lists that render.
  const freeViewShown = roleFilter === "free" && canAdminister;
  const filteredPeople = useMemo(
    () =>
      freeViewShown
        ? []
        : people.filter(
            (p) =>
              (roleFilter === "all" || (p.role ?? "free") === roleFilter) &&
              personMatchesSearch(p, searchQuery),
          ),
    [people, searchQuery, roleFilter, freeViewShown],
  );

  const createFamilyMutation = useMutation({
    mutationFn: (payload: { slug: string; name: string }) =>
      Effect.runPromise(api.familiesAdmin.createFamily({ payload })),
    onSettled: () => {
      setCreateFamilyOpen(false);
      void invalidateFamilyQueries(queryClient);
    },
  });

  const openForm = () => setFormOpen(true);
  const refresh = refreshAccounts;

  return (
    <main data-testid="people" className="mx-auto max-w-[1100px] px-5 pt-20 pb-16 md:px-8">
      <div className="mb-8 flex items-center justify-between">
        <h1 className="text-3xl font-bold tracking-tight">People</h1>
        {canAdminister ? (
          <div className="flex gap-3">
            <Button
              variant="ghost"
              onClick={() => setCreateFamilyOpen(true)}
              data-testid="create-family-btn"
            >
              Create Family
            </Button>
            <Button variant="ghost" onClick={() => setQrOpen(true)} data-testid="add-via-qr">
              Add via QR
            </Button>
            <Button onClick={openForm} data-testid="invite-student">
              Invite Student
            </Button>
          </div>
        ) : null}
      </div>

      {invited ? (
        <p
          data-testid="invite-sent"
          role="status"
          className="mb-6 rounded-md bg-green-50 px-4 py-3 text-sm text-green-800 dark:bg-green-950 dark:text-green-200"
        >
          Invitation sent to {invited}. Their account is ready for lessons now.
        </p>
      ) : null}

      <PendingInvitations invitations={pendingInvitations} onResent={refresh} />

      <div className="mb-6 flex flex-col gap-3 md:flex-row">
        <div className="flex-1">
          <SearchField
            value={searchQuery}
            onChange={setSearchQuery}
            placeholder="Search by name, username, or email..."
            data-testid="people-search"
          />
        </div>
        <div className="md:w-48">
          <Select
            id="people-role-filter"
            name="role"
            label="Role"
            value={roleFilter}
            onChange={setRoleFilter}
            options={ROLE_FILTER_OPTIONS}
            data-testid="people-role-filter"
          />
        </div>
      </div>

      {freeViewShown ? (
        <FreeMembers searchQuery={searchQuery} families={families} />
      ) : filteredPeople.length === 0 ? (
        <EmptyState
          message={
            searchQuery || roleFilter !== "all" ? "No people match your search." : "No people yet."
          }
          action={
            searchQuery || roleFilter !== "all" || !canAdminister
              ? undefined
              : { label: "Invite Student", onClick: openForm }
          }
        />
      ) : (
        <div className="flex flex-col gap-3">
          {filteredPeople.map((p) => (
            <Card key={p.id}>
              <div className="flex items-center justify-between">
                <div>
                  <Link
                    to="/people/$id"
                    params={{ id: p.id }}
                    className="font-semibold text-primary no-underline transition-colors hover:text-accent"
                  >
                    {p.name ?? p.username}
                  </Link>
                  <span className="ml-3 text-sm text-muted">@{p.username}</span>
                  <span className="ml-3 text-sm text-muted/60">{p.email}</span>
                  <span className="ml-3 text-xs tracking-wide text-muted uppercase">{p.role ?? "free"}</span>
                </div>
                <Link
                  to="/people/$id"
                  params={{ id: p.id }}
                  className="text-xs text-muted no-underline transition-colors hover:text-accent"
                >
                  View &rarr;
                </Link>
              </div>
            </Card>
          ))}
        </div>
      )}

      <InviteAccountModal
        open={formOpen}
        onClose={() => setFormOpen(false)}
        families={families}
        onInvited={(person) => {
          setInvited(person.name ?? person.username);
          refresh();
        }}
      />
      <QrInviteModal
        open={qrOpen}
        onClose={() => setQrOpen(false)}
        families={[...families]}
        onSuccess={() => {
          void invalidateAccountQueries(queryClient);
        }}
      />

      <CreateFamilyModal
        open={createFamilyOpen}
        onClose={() => setCreateFamilyOpen(false)}
        onSubmit={(value) => createFamilyMutation.mutate(value)}
      />
    </main>
  );
}

/** The free-members view, fetched only while the role filter asks for it and only admins read it. */
function FreeMembers({
  searchQuery,
  families,
}: {
  searchQuery: string;
  families: readonly Family[];
}) {
  const queryClient = useQueryClient();
  // Only admins reach this view, so the enroll action's course list loads with it.
  const { data: courses } = useQuery(adminCoursesQuery);
  const { data, isPending, isError, error } = useQuery(freeMembersQuery);

  // A failed refetch keeps the rows and any open form on screen; the failure is surfaced above
  // them. A failed first load has no rows to keep.
  if (isPending) return <p className="text-muted">Loading...</p>;
  if (!data) {
    return (
      <p role="alert" data-testid="free-members-error" className="text-red-600 dark:text-red-400">
        {getErrorMessage(error, "Free members could not be loaded.")}
      </p>
    );
  }

  return (
    <div>
      {isError ? (
        <p
          role="alert"
          data-testid="free-members-error"
          className="mb-4 text-red-600 dark:text-red-400"
        >
          {getErrorMessage(error, "Free members could not be loaded.")}
        </p>
      ) : null}
      <FreeMembersList
        members={data.members}
        families={families}
        courses={courses ?? []}
        canAdminister
        searchQuery={searchQuery}
        onChanged={() => {
          void invalidateAccountQueries(queryClient);
        }}
      />
    </div>
  );
}
