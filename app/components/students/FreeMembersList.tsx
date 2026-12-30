import { Effect } from "effect";
import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation } from "@tanstack/react-query";
import { api } from "../../lib/api.js";
import { personMatchesSearch } from "../../lib/personSearch.js";
import { signInProviderLabels, type Family, type FreeMember } from "../../../shared/schemas.js";
import { Button } from "../ui/Button.js";
import { Card } from "../ui/Card.js";
import { Select } from "../ui/Select.js";
import { EmptyState } from "../ui/EmptyState.js";
import { ConfirmDialog } from "../ui/ConfirmDialog.js";
import { RateModal } from "./StudentRecurringBilling.js";
import { EnrollCourseModal } from "./EnrollCourseModal.js";

/**
 * The admin's free-members list: every account with no role, with its sign-up, provider, last
 * session, matched contact submissions, and the actions that admit it. A submission's matched
 * account is read-only context: the address is free text a visitor typed.
 */
export function FreeMembersList({
  members,
  families,
  courses,
  canAdminister,
  searchQuery,
  onChanged,
}: {
  members: readonly FreeMember[];
  families: readonly Family[];
  courses: ReadonlyArray<{ id: string; title: string; instrument: string }>;
  canAdminister: boolean;
  searchQuery: string;
  onChanged: () => void;
}) {
  const filtered = members.filter((m) => personMatchesSearch(m, searchQuery));

  return (
    <div className="flex flex-col gap-3" data-testid="free-members">
      {filtered.length === 0 ? (
        <EmptyState
          message={searchQuery ? "No free members match your search." : "No free members yet."}
        />
      ) : (
        filtered.map((member) => (
          <FreeMemberRow
            key={member.id}
            member={member}
            families={families}
            courses={courses}
            canAdminister={canAdminister}
            onChanged={onChanged}
          />
        ))
      )}
    </div>
  );
}

function FreeMemberRow({
  member,
  families,
  courses,
  canAdminister,
  onChanged,
}: {
  member: FreeMember;
  families: readonly Family[];
  courses: ReadonlyArray<{ id: string; title: string; instrument: string }>;
  canAdminister: boolean;
  onChanged: () => void;
}) {
  const [admitRole, setAdmitRole] = useState<"student" | "parent" | null>(null);
  const [rateOpen, setRateOpen] = useState(false);
  const [enrollOpen, setEnrollOpen] = useState(false);
  const [familyOpen, setFamilyOpen] = useState(false);
  const [familyId, setFamilyId] = useState("");

  const admit = useMutation({
    mutationFn: (role: "student" | "parent") =>
      Effect.runPromise(api.peopleAdmin.admitPerson({ params: { id: member.id }, payload: { role } })),
    onSettled: onChanged,
    onSuccess: () => setAdmitRole(null),
  });

  const addToFamily = useMutation({
    mutationFn: () =>
      Effect.runPromise(
        api.peopleAdmin.addFamilyMember({
          params: { id: member.id },
          payload: { family_id: familyId },
        }),
      ),
    onSettled: onChanged,
    onSuccess: () => setFamilyOpen(false),
  });
  return (
    <Card data-testid="free-member" className="p-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="mb-1 flex flex-wrap items-center gap-x-3 gap-y-1">
            <Link
              to="/people/$id"
              params={{ id: member.id }}
              className="font-semibold text-primary no-underline transition-colors hover:text-accent"
            >
              {member.name ?? member.username}
            </Link>
            <span className="text-sm text-muted">@{member.username}</span>
            {member.email ? <span className="text-sm text-muted/60">{member.email}</span> : null}
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted">
            <span data-testid="free-member-provider">
              {member.provider ? `Signs in with ${signInProviderLabels[member.provider]}` : "No linked sign-in"}
            </span>
            <span>Signed up {formatDate(member.created_at)}</span>
            <span>
              {member.last_session_at
                ? `Last session ${formatDate(member.last_session_at)}`
                : "No session held now"}
            </span>
          </div>
        </div>
        {canAdminister ? (
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              variant="outline"
              size="xs"
              data-testid="admit-student"
              onClick={() => setAdmitRole("student")}
              disabled={admit.isPending}
            >
              Admit as student
            </Button>
            <Button
              variant="outline"
              size="xs"
              data-testid="admit-parent"
              onClick={() => setAdmitRole("parent")}
              disabled={admit.isPending}
            >
              Admit as parent
            </Button>
            <Button variant="outline" size="xs" onClick={() => setRateOpen(true)}>
              Set rate
            </Button>
            <Button variant="outline" size="xs" onClick={() => setEnrollOpen(true)}>
              Enroll
            </Button>
            <Button variant="outline" size="xs" onClick={() => setFamilyOpen(true)}>
              Add to family
            </Button>
          </div>
        ) : null}
      </div>

      {member.submissions.length > 0 ? (
        <div className="mt-4 flex flex-col gap-3 border-t border-overlay/6 pt-4">
          <p className="text-xs tracking-wide text-muted uppercase">Contact form</p>
          {member.submissions.map((submission) => (
            <div key={submission.id} data-testid="free-member-submission" className="text-sm">
              <div className="mb-1 flex flex-wrap gap-x-3 gap-y-1 text-muted">
                <span className="font-medium text-primary">{submission.name}</span>
                <span>{submission.email}</span>
                <span className="rounded-full border border-overlay/10 px-2 py-0.5 text-xs">
                  {submission.instrument}
                </span>
                {submission.spam_reason ? (
                  <span
                    data-testid="free-member-spam-reason"
                    className="rounded-full border border-overlay/10 px-2 py-0.5 text-[0.7rem] tracking-wide uppercase"
                  >
                    Spam: {submission.spam_reason}
                  </span>
                ) : null}
                <span className="text-xs">{formatDate(submission.created_at)}</span>
                {canAdminister ? (
                  <Link
                    to="/submissions"
                    search={{ id: submission.id }}
                    className="text-xs text-accent no-underline hover:underline"
                  >
                    Open in inbox
                  </Link>
                ) : null}
              </div>
              {submission.message ? (
                <p className="whitespace-pre-line text-muted">
                  {submission.message.length > 300
                    ? `${submission.message.slice(0, 300)}…`
                    : submission.message}
                </p>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      <ConfirmDialog
        open={admitRole !== null}
        title={admitRole ? `Admit as ${admitRole}?` : ""}
        message={`This gives ${member.name ?? member.username} the ${admitRole ?? ""} role, with everything that role may read and do.`}
        confirmLabel="Admit"
        confirmDisabled={admit.isPending}
        onConfirm={() => (admitRole ? admit.mutateAsync(admitRole).then(() => undefined) : undefined)}
        onCancel={() => setAdmitRole(null)}
      />

      {rateOpen ? (
        <RateModal
          studentId={member.id}
          rate={null}
          open
          onClose={() => setRateOpen(false)}
          onSaved={onChanged}
        />
      ) : null}

      {enrollOpen ? (
        <EnrollCourseModal
          studentId={member.id}
          courses={courses}
          enrolledCourseIds={EMPTY}
          onClose={() => setEnrollOpen(false)}
          onEnrolled={onChanged}
        />
      ) : null}

      <ConfirmDialog
        open={familyOpen}
        title="Add to family"
        message={`This puts ${member.name ?? member.username} into the family at once, with the family's usual rules. It does not change the account's role.`}
        confirmLabel="Add"
        confirmDisabled={familyId === ""}
        onConfirm={() => addToFamily.mutateAsync().then(() => undefined)}
        onCancel={() => setFamilyOpen(false)}
      >
        {/* Built only while the dialog is open; with it closed the row renders nothing here. */}
        {familyOpen ? (
          <Select
            id="add-family-member"
            name="family_id"
            label="Family"
            value={familyId}
            onChange={setFamilyId}
            options={[
              { value: "", label: "Select a family..." },
              ...families.map((f) => ({ value: f.id, label: f.name })),
            ]}
            data-testid="add-family-select"
          />
        ) : null}
      </ConfirmDialog>
    </Card>
  );
}

const EMPTY = new Set<string>();

const formatDate = (date: Date) =>
  date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: date.getFullYear() !== new Date().getFullYear() ? "numeric" : undefined,
  });
