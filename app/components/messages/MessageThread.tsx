import { useEffect, useRef } from "react";
import type { useMutation } from "@tanstack/react-query";
import type { Message } from "../../../shared/schemas.js";
import { Button } from "../ui/Button.js";
import { formatTime, type ConversationView } from "./helpers.js";
import { Link } from "@tanstack/react-router";

export function MessageThread({
  thread,
  view,
  readerId,
  composeText,
  setComposeText,
  sendMessageMutation,
  markReadMutation,
}: {
  thread: Message[];
  view: ConversationView;
  /**
   * The signed-in account. Opening the thread marks its messages to this account read; RLS lets
   * only the recipient's own login do that, so a parent acting for a child does not pass the child.
   */
  readerId: string;
  composeText: string;
  setComposeText: (text: string) => void;
  sendMessageMutation: ReturnType<
    typeof useMutation<Message, Error, { recipient_id?: string; body: string }>
  >;
  markReadMutation: ReturnType<typeof useMutation<{ success: true }, Error, string>>;
}) {
  const markedRef = useRef(new Set<string>());
  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);

  // Auto-scroll to latest message
  useEffect(() => {
    sentinelRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [thread]);

  // Mark unread messages as read
  useEffect(() => {
    const unread = thread.filter(
      (m) => m.recipient_id === readerId && !m.is_read && !markedRef.current.has(m.id),
    );
    unread.forEach((m) => {
      markedRef.current.add(m.id);
      markReadMutation.mutate(m.id);
    });
  }, [thread, readerId, markReadMutation]);

  const onSend = () => {
    const body = composeText.trim();
    if (!body) return;
    sendMessageMutation.mutate(
      { recipient_id: view.replyTo, body },
      { onSuccess: () => setComposeText("") },
    );
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      onSend();
    }
  };

  return (
    <div data-testid="message-thread" className="flex h-full flex-col">
      {/* Header */}
      <div className="shrink-0 border-b border-overlay/6 px-5 py-3">
        <h2 className="text-lg font-semibold text-primary">
          {view.linkedPersonId ? (
            <Link to="/people/$id" params={{ id: view.linkedPersonId }}>
              {view.title}
            </Link>
          ) : (
            view.title
          )}
        </h2>
      </div>

      {/* Messages */}
      <div ref={scrollRef} className="flex flex-1 flex-col gap-3 overflow-y-auto px-5 py-4">
        {thread.map((msg) => {
          const isMine = view.fromViewerSide(msg);
          return (
            <div key={msg.id} className={`flex ${isMine ? "justify-end" : "justify-start"}`}>
              <div
                className={[
                  "max-w-[75%] rounded-xl px-4 py-2.5 text-sm leading-relaxed",
                  isMine ? "bg-accent/20 text-primary" : "bg-overlay/6 text-primary",
                ].join(" ")}
              >
                <p className="wrap-break-word whitespace-pre-wrap">{msg.body}</p>
                <p className={`mt-1 text-xs ${isMine ? "text-accent/50" : "text-muted/40"}`}>
                  {formatTime(msg.created_at)}
                </p>
              </div>
            </div>
          );
        })}
        <div ref={sentinelRef} />
      </div>

      {/* Compose */}
      <div className="shrink-0 border-t border-overlay/6 px-5 py-3">
        <div className="flex items-end gap-3">
          <textarea
            data-testid="compose-input"
            value={composeText}
            onChange={(e) => setComposeText(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder="Type a message..."
            rows={2}
            className="min-w-0 flex-1 resize-none rounded-lg border border-overlay/10 bg-card px-4 py-3 text-sm text-primary outline-hidden transition-colors placeholder:text-muted/50 focus:border-accent focus:ring-1 focus:ring-accent/50"
          />
          <Button
            data-testid="send-btn"
            onClick={onSend}
            disabled={!composeText.trim()}
            className="shrink-0"
          >
            Send
          </Button>
        </div>
      </div>
    </div>
  );
}
