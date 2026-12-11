import { Effect, Option, Schema as S } from "effect";
import { withAuthContext } from "../../../server/visitor.js";
import { useEffect, useState } from "react";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import { requireCapability } from "../../lib/requireCapability.js";
import { useMutation } from "@tanstack/react-query";
import { createServerFn } from "@tanstack/react-start";
import { getCookie } from "@tanstack/react-start/server";
import { Sessions } from "../../../server/services/sessions.js";
import { userCan } from "../../lib/capabilities.js";
import { api } from "../../lib/api.js";
import type { Submission } from "../../../shared/schemas.js";
import { runServerEffect } from "../../lib/serverEffect.js";
import { Practice } from "../../../server/services/practice.js";
import { Forbidden } from "@danielfgray/stompbox/http";
import { Families } from "../../../server/services/families.js";
import { serializeFamily } from "../../../shared/responseMappers.js";
import {
  inboxActions,
  offeredMethods,
  replyLink,
  trialCalendarLink,
} from "../../../shared/contactLinks.js";
import type { ContactMethod } from "../../../shared/contactOptions.js";
import { Button, LinkButton } from "../../components/ui/Button.js";
import { InviteAccountModal } from "../../components/students/InviteAccountModal.js";
import { EmptyState } from "../../components/ui/EmptyState.js";
import { Main } from "../../components/ui/Container.js";
import { Disclosure, DisclosureTrigger, DisclosurePanel } from "../../components/ui/Disclosure.js";
import { DisclosureGroup } from "../../components/ui/DisclosureGroup.js";
import { contact } from "../../config.js";

const PAGE_SIZE = 25;

const getSubmissionsPageData = createServerFn({ method: "GET" }).handler(() =>
  runServerEffect(
    Effect.gen(function* () {
      const token = getCookie("session");
      const session = yield* Sessions.use((sessions) => sessions.requireSession(token));
      if (!userCan(session.user, "administer")) {
        throw new Forbidden({ message: "Forbidden", reason: "access_denied" });
      }
      const { inbox, spam, families } = yield* Effect.all({
        inbox: Practice.use((practiceService) => practiceService.listSubmissions(5000, 0)),
        spam: Practice.use((practiceService) => practiceService.listSubmissions(5000, 0, true)),
        families: Families.use((familyService) => familyService.listFamilies()),
      }).pipe(withAuthContext(session.session.id));
      return { inbox, spam, families: families.map(serializeFamily) };
    }),
  ),
);

/**
 * A link from the admin's notification email names one submission, and may name the action to
 * open for it. A malformed search opens the inbox as if it named nothing.
 */
const SubmissionsSearch = S.Struct({
  id: S.optional(S.String),
  action: S.optional(S.Literals(inboxActions)),
});

export const Route = createFileRoute("/_authed/submissions")({
  validateSearch: (search: Record<string, unknown>) =>
    Option.getOrElse(
      S.decodeUnknownOption(SubmissionsSearch)(search),
      (): typeof SubmissionsSearch.Type => ({}),
    ),
  beforeLoad: requireCapability("administer"),
  head: () => ({
    meta: [{ title: "Submissions | DFG Portal" }],
  }),
  loader: () => getSubmissionsPageData(),
  component: SubmissionsPage,
  pendingComponent: () => <Main className="text-muted">Loading...</Main>,
});

function SubmissionsPage() {
  const router = useRouter();
  const { inbox, spam, families } = Route.useLoaderData();
  const search = Route.useSearch();
  // The submission an email link names opens in its own list, on its own page.
  const linked = [...inbox, ...spam].find((s) => s.id === search.id);
  const [showSpam, setShowSpam] = useState(() => Boolean(linked?.spam_reason));
  const allSubmissions = showSpam ? spam : inbox;
  const sorted = newestFirst(allSubmissions);

  const [page, setPage] = useState(() =>
    linked ? Math.floor(sorted.findIndex((s) => s.id === linked.id) / PAGE_SIZE) : 0,
  );
  const [inviting, setInviting] = useState<Submission | null>(() =>
    search.action === "invite" && linked ? linked : null,
  );

  useEffect(() => {
    if (linked) {
      document.getElementById(rowId(linked.id))?.scrollIntoView({ block: "center" });
    }
  }, []);

  const total = sorted.length;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const paged = sorted.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

  const setRead = useMutation({
    mutationFn: ({ id, isRead }: { id: string; isRead: boolean }) =>
      Effect.runPromise(
        api.practiceAdmin.updateSubmission({
          params: { id },
          payload: { is_read: isRead },
        }),
      ),
    onSettled: () => {
      void router.invalidate();
    },
  });

  // A row in the inbox can be marked as spam; a row in the spam list can be put back.
  const toggleSpam = useMutation({
    mutationFn: (s: Submission) =>
      Effect.runPromise(
        api.practiceAdmin.updateSubmissionSpam({
          params: { id: s.id },
          payload: { is_spam: !s.spam_reason },
        }),
      ),
    onSettled: () => {
      void router.invalidate();
    },
  });

  const formatPhone = (phone: string | null | undefined) => {
    if (!phone) return null;
    const cleaned = phone.replace(/\D/g, "");
    if (cleaned.length === 10)
      return `(${cleaned.slice(0, 3)}) ${cleaned.slice(3, 6)}-${cleaned.slice(6)}`;
    if (cleaned.length === 11)
      return `+${cleaned[0]} (${cleaned.slice(1, 4)}) ${cleaned.slice(4, 7)}-${cleaned.slice(7)}`;
    return phone;
  };

  return (
    <Main data-testid="submissions">
      <div className="mb-8 flex items-center justify-between">
        <h1 className="text-3xl font-bold tracking-tight">Contact Submissions</h1>
        <div className="flex items-center gap-3">
          {allSubmissions.length > 0 ? (
            <span className="rounded-full bg-accent/12 px-3 py-1 text-sm font-semibold text-accent">
              {allSubmissions.length} total
            </span>
          ) : null}
          <Button
            variant="outline"
            data-testid="spam-filter"
            aria-pressed={showSpam}
            onClick={() => {
              setShowSpam(!showSpam);
              setPage(0);
            }}
            size="sm"
            className="whitespace-nowrap"
          >
            {showSpam ? "Show inbox" : `Show spam (${spam.length})`}
          </Button>
        </div>
      </div>

      {paged.length === 0 ? (
        <EmptyState message={showSpam ? "No spam." : "No contact submissions yet."} />
      ) : (
        <>
          <DisclosureGroup className="flex flex-col gap-2">
            {paged.map((s) => (
              <div
                key={s.id}
                id={rowId(s.id)}
                data-testid="submission"
                className={`rounded-xl border bg-card p-5 transition-colors ${
                  s.is_read
                    ? "border-overlay/6"
                    : "dark:border-accent-dark/40 dark:bg-accent-dark/3 border-accent/40 bg-accent/3"
                } ${s.id === linked?.id ? "ring-2 ring-accent/60" : ""}`}
              >
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0 flex-1">
                    <div className="mb-1 flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span className="font-semibold text-primary">{s.name}</span>
                      {!s.is_read ? (
                        <span className="shrink-0 rounded-full bg-accent/15 px-2 py-0.5 text-[0.7rem] font-semibold tracking-wide text-accent uppercase">
                          New
                        </span>
                      ) : null}
                      {s.spam_reason ? (
                        <span
                          data-testid="spam-reason"
                          className="shrink-0 rounded-full border border-overlay/10 px-2 py-0.5 text-[0.7rem] tracking-wide text-muted uppercase"
                        >
                          Spam: {s.spam_reason}
                        </span>
                      ) : null}
                    </div>
                    <div className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted">
                      <a href={`mailto:${s.email}`} className="text-accent hover:underline">
                        {s.email}
                      </a>
                      {s.phone ? <span>{formatPhone(s.phone)}</span> : null}
                      <span className="rounded-full border border-overlay/10 px-2 py-0.5 text-xs">
                        {s.instrument}
                      </span>
                      <span className="rounded-full border border-overlay/10 px-2 py-0.5 text-xs">
                        {s.format}
                      </span>
                      {s.contact_methods.length > 0 ? (
                        <span data-testid="contact-methods">
                          Contact by:{" "}
                          {contact.methods
                            .filter((m) => s.contact_methods.includes(m.value))
                            .map((m) => m.label)
                            .join(", ")}
                        </span>
                      ) : null}
                    </div>
                    {s.location_city ? (
                      <div className="mb-1 text-xs text-muted/60">
                        {[s.location_city, s.location_region, s.location_country]
                          .filter(Boolean)
                          .join(", ")}
                      </div>
                    ) : null}
                    {s.message ? (
                      <div className="text-sm text-muted">
                        {s.message.length > 200 ? (
                          <Disclosure id={s.id}>
                            {({ isExpanded }) => (
                              <>
                                <span>{s.message.slice(0, 200)}...</span>
                                <DisclosureTrigger className="ml-1 text-accent hover:underline">
                                  {isExpanded ? "Show less" : "Show more"}
                                </DisclosureTrigger>
                                <DisclosurePanel>
                                  <span>{s.message}</span>
                                </DisclosurePanel>
                              </>
                            )}
                          </Disclosure>
                        ) : (
                          s.message
                        )}
                      </div>
                    ) : null}
                    <div className="mt-3 flex flex-wrap gap-2">
                      {offeredMethods(s).map((method) => (
                        <LinkButton
                          key={method}
                          href={replyLink(s, method)}
                          variant="outline"
                          size="xs"
                          autoFocus={s.id === linked?.id && search.action === method}
                        >
                          {replyLabels[method]}
                        </LinkButton>
                      ))}
                      <LinkButton
                        href={trialCalendarLink(s)}
                        target="_blank"
                        variant="outline"
                        size="xs"
                      >
                        Add trial to calendar
                      </LinkButton>
                      <Button variant="outline" size="xs" onClick={() => setInviting(s)}>
                        Invite to portal
                      </Button>
                    </div>
                  </div>

                  <div className="flex shrink-0 flex-col items-end gap-2">
                    <time
                      dateTime={s.created_at.toISOString()}
                      className="text-xs whitespace-nowrap text-muted"
                    >
                      {s.created_at.toLocaleDateString("en-US", {
                        month: "short",
                        day: "numeric",
                        year:
                          s.created_at.getFullYear() !== new Date().getFullYear()
                            ? "numeric"
                            : undefined,
                      })}
                    </time>
                    <Button
                      variant="ghost"
                      onClick={() => setRead.mutate({ id: s.id, isRead: !s.is_read })}
                      disabled={setRead.isPending}
                      size="sm"
                      className="whitespace-nowrap"
                    >
                      {s.is_read ? "Mark unread" : "Mark read"}
                    </Button>
                    <Button
                      variant="ghost"
                      data-testid="toggle-spam"
                      onClick={() => toggleSpam.mutate(s)}
                      disabled={toggleSpam.isPending}
                      size="sm"
                      className="whitespace-nowrap"
                    >
                      {s.spam_reason ? "Not spam" : "Mark spam"}
                    </Button>
                  </div>
                </div>
              </div>
            ))}
          </DisclosureGroup>

          {totalPages > 1 ? (
            <div className="mt-6 flex items-center justify-center gap-2">
              <Button
                variant="outline"
                onClick={() => setPage(Math.max(0, page - 1))}
                disabled={page === 0}
                size="sm"
              >
                Previous
              </Button>
              <span className="text-sm text-muted">
                Page {page + 1} of {totalPages}
              </span>
              <Button
                variant="outline"
                onClick={() => setPage(Math.min(totalPages - 1, page + 1))}
                disabled={page >= totalPages - 1}
                size="sm"
              >
                Next
              </Button>
            </div>
          ) : null}
        </>
      )}

      {inviting ? (
        <InviteAccountModal
          key={inviting.id}
          open
          onClose={() => setInviting(null)}
          families={families}
          initial={{ name: inviting.name, email: inviting.email }}
          onInvited={() => setRead.mutate({ id: inviting.id, isRead: true })}
        />
      ) : null}
    </Main>
  );
}

const replyLabels = {
  email: "Reply by email",
  call: "Call",
  text: "Text",
} satisfies Record<ContactMethod, string>;

const rowId = (id: string) => `submission-${id}`;

const newestFirst = (submissions: ReadonlyArray<Submission>) =>
  [...submissions].sort((a, b) => b.created_at.getTime() - a.created_at.getTime());
