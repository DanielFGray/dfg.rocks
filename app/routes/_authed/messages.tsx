import { useState, useRef } from "react";
import { useMove, useSeparator, mergeProps } from "react-aria";
import { Effect } from "effect";
import { withAuthContext } from "../../../server/visitor.js";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { createServerFn } from "@tanstack/react-start";
import { getCookie } from "@tanstack/react-start/server";
import { api } from "../../lib/api.js";
import { useAuth } from "../../lib/hooks/useAuth.js";
import { userCan } from "../../lib/capabilities.js";
import { Button } from "../../components/ui/Button.js";
import { EmptyState } from "../../components/ui/EmptyState.js";
import { conversationView, groupByMember } from "../../components/messages/helpers.js";
import { MessageThread } from "../../components/messages/MessageThread.js";
import { ConversationList } from "../../components/messages/ConversationList.js";
import { runServerEffect } from "../../lib/serverEffect.js";
import { Messages } from "../../../server/services/messages.js";
import { serializeMessage } from "../../../shared/responseMappers.js";
import { Sessions, resolveEffectiveStudent } from "../../../server/services/sessions.js";

const getMessagesPageData = createServerFn({ method: "GET" }).handler(() =>
  runServerEffect(
    Effect.gen(function* () {
      const session = yield* Sessions.use((sessions) =>
        sessions.requireSession(getCookie("session")),
      );
      return yield* Effect.gen(function* () {
        const messageService = yield* Messages;

        const effective = resolveEffectiveStudent(session);
        const filterStudentId = effective.isActing ? effective.studentId : undefined;

        const messages = yield* messageService.messages(
          {
            limit: 50,
            offset: 0,
          },
          filterStudentId,
        );
        const participantIds = new Set(messages.flatMap((m) => [m.sender_id, m.recipient_id]));
        const participants = yield* messageService.participants([...participantIds]);

        return {
          messages: messages.map(serializeMessage),
          participants,
          /** The member whose conversation a viewer outside staff reads and writes in. */
          ownMemberId: effective.studentId,
        };
      }).pipe(withAuthContext(session.session.id));
    }),
  ),
);

export const Route = createFileRoute("/_authed/messages")({
  head: () => ({ meta: [{ title: "Messages | DFG Portal" }] }),
  loader: () => getMessagesPageData(),
  component: MessagesPage,
  pendingComponent: () => (
    <main className="mx-auto max-w-[1100px] px-5 pt-20 pb-16 text-muted md:px-8">Loading...</main>
  ),
});

/* ---------------------------------------------------------------------------
 * ResizableSidebar
 * --------------------------------------------------------------------------- */

function ResizableSidebar({
  width,
  onWidthChange,
  children,
}: {
  width: number;
  onWidthChange: (w: number) => void;
  children: React.ReactNode;
}) {
  const widthRef = useRef(width);
  widthRef.current = width;

  const { moveProps } = useMove({
    onMoveStart() {
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
    },
    onMove(e) {
      const next = Math.max(200, Math.min(500, widthRef.current + e.deltaX));
      widthRef.current = next;
      onWidthChange(next);
    },
    onMoveEnd() {
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    },
  });

  const { separatorProps } = useSeparator({ orientation: "vertical" });

  return (
    <div className="flex shrink-0" style={{ width }}>
      <div className="flex min-w-0 flex-1 flex-col">{children}</div>
      <div
        {...mergeProps(moveProps, separatorProps)}
        tabIndex={0}
        aria-valuenow={width}
        aria-valuemin={200}
        aria-valuemax={500}
        className="relative z-10 -mr-[4px] w-2 shrink-0 cursor-col-resize
          rounded-sm bg-overlay/4
          outline-hidden transition-colors
          hover:bg-accent/20 focus-visible:ring-1 focus-visible:ring-accent
          focus-visible:ring-inset active:bg-accent/40"
      />
    </div>
  );
}

/* ---------------------------------------------------------------------------
 * MessagesPage
 * --------------------------------------------------------------------------- */

function MessagesPage() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { user, can, effectiveUserId } = useAuth();
  // Staff read every member's conversation; a member reads and writes only their own.
  const staffInbox = can("messageStudents");
  const writesToStaff = can("messageStaff");
  const [sidebarWidth, setSidebarWidth] = useState(288);
  const { messages: allMessages, participants, ownMemberId } = Route.useLoaderData();

  const people = new Map(participants.map((p) => [p.id, p]));
  const isStaff = (id: string) => userCan(people.get(id), "messageStudents");
  const getName = (memberId: string): string => {
    const person = people.get(memberId);
    return person ? (person.name ?? person.username) : "Unknown member";
  };

  if (!user || !effectiveUserId) return null;

  const allConversations = groupByMember(allMessages, isStaff);
  const ownThread = writesToStaff ? allConversations.get(ownMemberId) : undefined;
  const conversations = staffInbox
    ? allConversations
    : new Map(ownThread ? [[ownMemberId, ownThread]] : []);
  const memberIds = Array.from(conversations.keys());

  const [selectedMember, setSelectedMember] = useState<string | null>(null);
  const [composeText, setComposeText] = useState("");

  // Auto-select first conversation if none selected
  const activeMember =
    selectedMember && conversations.has(selectedMember)
      ? selectedMember
      : memberIds.length > 0
        ? memberIds[0]!
        : null;

  // ---- Mutations ----
  const sendMessageMutation = useMutation({
    mutationFn: (payload: { recipient_id?: string; body: string }) =>
      Effect.runPromise(api.messages.createMessage({ payload })),
    onSettled: () => {
      void router.invalidate();
    },
  });

  const markReadMutation = useMutation({
    mutationFn: (id: string) =>
      Effect.runPromise(
        api.messages.markMessageRead({
          params: { id },
          payload: { is_read: true },
        }),
      ),
    onSettled: () => {
      void router.invalidate();
      // The nav's unread count is a query of its own. A realtime event refreshes it only when the
      // event stream is already open, so a thread opened straight after page load refreshes it here.
      void queryClient.invalidateQueries({ queryKey: ["messages"] });
    },
  });

  // ---- No conversations: empty or compose ----
  if (conversations.size === 0) {
    if (!writesToStaff) {
      return (
        <main data-testid="messages" className="mx-auto max-w-[1100px] px-5 pt-20 pb-16 md:px-8">
          <h1 className="mb-8 text-3xl font-bold tracking-tight">Messages</h1>
          <EmptyState message="No messages yet. Messages with students will appear here." />
        </main>
      );
    }

    // A member with no messages yet: the first one goes to staff.
    const onSend = () => {
      const body = composeText.trim();
      if (!body) return;
      sendMessageMutation.mutate(
        { body },
        {
          onSuccess: () => setComposeText(""),
        },
      );
    };

    const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        onSend();
      }
    };

    return (
      <main data-testid="messages" className="mx-auto max-w-[1100px] px-5 pt-20 pb-16 md:px-8">
        <h1 className="mb-8 text-3xl font-bold tracking-tight">Messages</h1>
        <div className="rounded-xl border border-overlay/6 bg-card p-5">
          <p className="mb-4 text-sm text-muted">Send a message to your teacher.</p>
          <div className="flex flex-col gap-3">
            <textarea
              data-testid="compose-input"
              value={composeText}
              onChange={(e) => setComposeText(e.target.value)}
              onKeyDown={onKeyDown}
              placeholder="Type a message..."
              rows={3}
              className="resize-none rounded-lg border border-overlay/10 bg-card px-4 py-3 text-sm text-primary outline-hidden transition-colors placeholder:text-muted/50 focus:border-accent focus:ring-1 focus:ring-accent/50"
            />
            <div className="flex justify-end">
              <Button data-testid="send-btn" onClick={onSend} disabled={!composeText.trim()}>
                Send
              </Button>
            </div>
          </div>
        </div>
      </main>
    );
  }

  const activeThread = activeMember ? (conversations.get(activeMember) ?? []) : [];

  return (
    <main data-testid="messages" className="mx-auto max-w-[1100px] px-5 pt-20 pb-16 md:px-8">
      <h1 className="mb-6 text-3xl font-bold tracking-tight">Messages</h1>

      <div className={`flex h-[calc(100vh-12rem)] ${staffInbox ? "gap-0" : "gap-4"}`}>
        {/* Conversation list sidebar */}
        {staffInbox && (
          <ResizableSidebar width={sidebarWidth} onWidthChange={setSidebarWidth}>
            <ConversationList
              conversations={conversations}
              activeMember={activeMember}
              myId={effectiveUserId}
              getName={getName}
              onSelect={(id) => {
                setSelectedMember(id);
                setComposeText("");
              }}
            />
          </ResizableSidebar>
        )}

        {/* Thread panel */}
        <div className="flex-1 overflow-hidden rounded-xl border border-overlay/6 bg-card">
          {activeMember ? (
            <MessageThread
              thread={activeThread}
              view={conversationView(activeMember, activeThread, getName(activeMember), {
                staffSide: staffInbox,
                viewPeople: can("viewPeople"),
              })}
              readerId={effectiveUserId}
              composeText={composeText}
              setComposeText={setComposeText}
              sendMessageMutation={sendMessageMutation}
              markReadMutation={markReadMutation}
            />
          ) : (
            <div className="flex h-full items-center justify-center text-muted">
              Select a conversation
            </div>
          )}
        </div>
      </div>
    </main>
  );
}
