/**
 * Notices: what the app tells a user about, and by which channel. A user gets each kind by each
 * channel unless they turn it off. Security mail and bill emails are not notices and always go.
 */
import { Schema as S } from "effect";

/** The kinds of notice the app sends. app_public.notice_opt_outs checks the same list. */
export const NoticeKind = S.Literals(["message", "lesson_change"]);
export type NoticeKind = typeof NoticeKind.Type;

/** The channels a notice goes by. app_public.notice_opt_outs checks the same list. */
export const NoticeChannel = S.Literals(["email", "push"]);
export type NoticeChannel = typeof NoticeChannel.Type;

/** Whether one kind of notice reaches the user by one channel. */
export const NoticeSetting = S.Struct({
  kind: NoticeKind,
  channel: NoticeChannel,
  enabled: S.Boolean,
});
export type NoticeSetting = typeof NoticeSetting.Type;

/** What the settings page and the unsubscribe page call each kind. */
export const noticeKindLabels: Record<NoticeKind, string> = {
  message: "New messages",
  lesson_change: "Lesson changes",
};

/** What the unsubscribe page says still tells the user about each kind. */
export const noticeKindElsewhere: Record<NoticeKind, string> = {
  message: "The portal still shows new messages when you sign in.",
  lesson_change: "The portal still shows your lessons when you sign in.",
};

/** What the settings page and the unsubscribe page call each channel. */
export const noticeChannelLabels: Record<NoticeChannel, string> = {
  email: "Email",
  push: "Push",
};
