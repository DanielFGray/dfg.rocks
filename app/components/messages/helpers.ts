import type { Message } from "../../../shared/schemas.js";

/**
 * Groups messages into conversations, one per member (a student, parent or free member). Staff
 * share the other side, so a conversation holds every staff member's messages with that member.
 * A message belongs to its sender's conversation, unless staff sent it; then it belongs to its
 * recipient's. Each conversation is sorted oldest first.
 */
export function groupByMember(
  messages: readonly Message[],
  isStaff: (accountId: string) => boolean,
): Map<string, Message[]> {
  const groups = new Map<string, Message[]>();
  messages.forEach((msg) => {
    const memberId = isStaff(msg.sender_id) ? msg.recipient_id : msg.sender_id;
    const thread = groups.get(memberId);
    if (thread) {
      thread.push(msg);
    } else {
      groups.set(memberId, [msg]);
    }
  });
  groups.forEach((thread) => {
    thread.sort((a, b) => a.created_at.getTime() - b.created_at.getTime());
  });
  return groups;
}

/** How one conversation shows to its viewer, who reads it from one of its two sides. */
export type ConversationView = {
  /** The thread heading. */
  title: string;
  /** The person page the heading links to, or null when the viewer may not open it. */
  linkedPersonId: string | null;
  /** The recipient of a reply; undefined lets the server choose a staff member. */
  replyTo: string | undefined;
  /** Whether the viewer's side sent the message, which places it on the right. */
  fromViewerSide: (msg: Message) => boolean;
};

/**
 * The view of `memberId`'s conversation, whose messages are `thread` (oldest first). Staff see the
 * member by name and reply to them. The member's side sees "Teacher" and replies to the staff
 * account in the latest message, so the staff member being answered gets the reply, its unread
 * count and its notice. The heading links to the member only for a viewer who may open people
 * pages.
 */
export function conversationView(
  memberId: string,
  thread: readonly Message[],
  memberName: string,
  viewer: { staffSide: boolean; viewPeople: boolean },
): ConversationView {
  const fromMember = (msg: Message) => msg.sender_id === memberId;
  if (viewer.staffSide) {
    return {
      title: memberName,
      linkedPersonId: viewer.viewPeople ? memberId : null,
      replyTo: memberId,
      fromViewerSide: (msg) => !fromMember(msg),
    };
  }
  const latest = thread.at(-1);
  return {
    title: "Teacher",
    linkedPersonId: null,
    replyTo: latest && (fromMember(latest) ? latest.recipient_id : latest.sender_id),
    fromViewerSide: fromMember,
  };
}

/**
 * The messages to `readerId` that are unread: one conversation's, or all of them. The one unread
 * rule for the nav count, a conversation's badge, the dashboard and the thread that marks them
 * read. `readerId` is the effective reader (`useAuth().effectiveUserId`): the child while a parent
 * acts for them, the signed-in user otherwise.
 */
export function unreadMessages(thread: readonly Message[], readerId: string): Message[] {
  return thread.filter((m) => m.recipient_id === readerId && !m.is_read);
}

export function unreadCount(thread: readonly Message[], readerId: string): number {
  return unreadMessages(thread, readerId).length;
}

/** Format a timestamp for display. */
export function formatTime(d: Date): string {
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}
