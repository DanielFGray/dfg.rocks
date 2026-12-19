import { Clock, Config, Context, Duration, Effect, Layer, Option, Schema as S } from "effect";
import { sql } from "kysely";
import { runnerOn, toDatabaseError } from "@danielfgray/stompbox/db";
import { OwnerPool } from "../pools.js";
import { makeAddJob } from "../addJob.js";
import type { DB } from "../../generated/db.js";
import { BUSINESS_TIME_ZONE } from "../../shared/dateRanges.js";
import { Notices } from "./notices.js";
import { Push } from "./push.js";

/** The payload of messages__notify, which the insert trigger on app_public.messages queues. */
export const MessageNotify = S.Struct({ id: S.String });

/** The payload of messages__email_unread: the user to email. */
export const UnreadMessagesEmail = S.Struct({ user_id: S.String });

/** The payload of messages__push: the message, and the user to push it to. */
export const MessagePush = S.Struct({ id: S.String, user_id: S.String });

/** How long after the first unread message its email waits, so a burst of messages sends one. */
const unreadEmailDelay = Duration.minutes(10);

/** The most messages one email shows, and the most characters of each body. */
const shownMessages = 20;
const shownBodyLength = 1000;
/** The most characters of a message a push shows: a notification shows a few lines. */
const pushedBodyLength = 140;

/**
 * Tells users about new messages. A message is told to its recipient and, when the recipient is a
 * student, to each parent in the student's families (app_private.message_notified_users), never
 * to its sender. Each of them gets a push at once (Push.send skips it while they have a focused
 * tab) and one email per burst: the first unread message starts a per-user job, later ones in the
 * next ten minutes join it, and the email lists every message still unread that no earlier email
 * covered.
 */
export class MessageNotices extends Context.Service<MessageNotices>()("dfg-rocks/messageNotices", {
  make: Effect.gen(function* () {
    const pool = yield* OwnerPool;
    const owner = runnerOn<DB, never>(Effect.succeed(pool));
    const addJob = makeAddJob(pool);
    const notices = yield* Notices;
    const push = yield* Push;
    const rootUrl = Config.NonEmptyString("VITE_ROOT_URL");

    return {
      /** messages__notify: queues the push and the unread-messages email of each user told about the message. */
      notify: Effect.fn("MessageNotices.notify")(function* ({ id }: typeof MessageNotify.Type) {
        const message = yield* owner.maybe(
          S.Struct({ sender_id: S.String, recipient_id: S.String }),
          (k) =>
            k
              .selectFrom("app_public.messages")
              .select(["sender_id", "recipient_id"])
              .where("id", "=", id),
        );
        if (Option.isNone(message)) return;
        const { sender_id, recipient_id } = message.value;
        const told = yield* owner.all(S.Struct({ user_id: S.String }), (k) =>
          k.selectNoFrom(
            sql<string>`app_private.message_notified_users(${recipient_id}::uuid)`.as("user_id"),
          ),
        );
        const runAt = new Date(
          (yield* Clock.currentTimeMillis) + Duration.toMillis(unreadEmailDelay),
        );
        yield* Effect.forEach(
          told.filter(({ user_id }) => user_id !== sender_id),
          ({ user_id }) =>
            Effect.all([
              // One job per user, so a failed push to one user is not retried for the others.
              addJob("messages__push", { id, user_id }),
              addJob(
                "messages__email_unread",
                { user_id },
                { runAt, jobKey: `messages__email_unread:${user_id}`, preserveRunAt: true },
              ),
            ]),
          { discard: true },
        );
      }),

      /** messages__push: pushes the message to `user_id`'s browsers. */
      pushMessage: Effect.fn("MessageNotices.pushMessage")(function* ({
        id,
        user_id,
      }: typeof MessagePush.Type) {
        const message = yield* owner.maybe(Pushed, (k) =>
          k
            .selectFrom("app_public.messages as message")
            .innerJoin("app_public.users as sender", "sender.id", "message.sender_id")
            .innerJoin("app_public.users as recipient", "recipient.id", "message.recipient_id")
            .select([
              "message.recipient_id",
              "message.body",
              displayName("sender").as("sender"),
              displayName("recipient").as("recipient"),
            ])
            .where("message.id", "=", id),
        );
        if (Option.isNone(message)) return;
        const { recipient_id, body, sender, recipient } = message.value;
        yield* push.send(user_id, "message", {
          // A parent is told of a message to their child, so the title names the child.
          title: recipient_id === user_id ? sender : `${sender} to ${recipient}`,
          body: body.length > pushedBodyLength ? `${body.slice(0, pushedBodyLength)}…` : body,
          tag: `message-${id}`,
          path: "/messages",
        });
      }),

      /**
       * messages__email_unread: emails `user_id` the unread messages told to them that no earlier
       * email covered. Sends nothing when the user turned message email off, has no primary email
       * address (which is always verified), or has read them all. It runs in one transaction, so
       * the email and the record of what it covered commit together.
       */
      emailUnread: Effect.fn("MessageNotices.emailUnread")(
        function* ({ user_id }: typeof UnreadMessagesEmail.Type) {
          if (!(yield* notices.isOn(user_id, "message", "email"))) return;
          const user = yield* owner.maybe(Reader, (k) =>
            k
              .selectFrom("app_public.users as user")
              .leftJoinLateral(
                (eb) =>
                  eb
                    .selectFrom("app_public.user_emails")
                    .select("email")
                    .whereRef("user_id", "=", "user.id")
                    .where("is_primary", "=", true)
                    .limit(1)
                    .as("address"),
                (join) => join.onTrue(),
              )
              .select(["user.name", "user.username", "address.email"])
              .where("user.id", "=", user_id),
          );
          if (Option.isNone(user) || !user.value.email) return;
          const { email } = user.value;

          const unread = yield* owner.all(Unread, (k) =>
            k
              .selectFrom("app_public.messages as message")
              .innerJoin("app_private.user_secrets as secrets", (join) =>
                join.on("secrets.user_id", "=", user_id),
              )
              .innerJoin("app_public.users as sender", "sender.id", "message.sender_id")
              .innerJoin("app_public.users as recipient", "recipient.id", "message.recipient_id")
              .select([
                "message.id",
                "message.recipient_id",
                "message.body",
                "message.created_at",
                displayName("sender").as("sender"),
                displayName("recipient").as("recipient"),
              ])
              .where("message.is_read", "=", false)
              .where("message.sender_id", "<>", user_id)
              .where(
                sql<boolean>`${user_id}::uuid in (select app_private.message_notified_users(message.recipient_id))`,
              )
              // Compared in SQL: a JavaScript Date would drop the timestamps' microseconds.
              .where(
                sql<boolean>`message.created_at > secrets.messages_emailed_until`,
              )
              .orderBy("message.created_at", "asc"),
          );
          if (unread.length === 0) return;

          const shown = unread.slice(-shownMessages);
          const senders = [...new Set(unread.map((message) => message.sender))];
          const unsubscribe = yield* notices.unsubscribeEmail(user_id, "message");
          const root = yield* rootUrl.pipe(Effect.orDie);
          yield* addJob("send_email", {
            options: {
              to: email,
              subject:
                unread.length === 1
                  ? `New message from ${senders[0]}`
                  : `${unread.length} new messages from ${senders.join(", ")}`,
              headers: unsubscribe.headers,
            },
            template: "unread_messages.mjml",
            variables: {
              displayName: user.value.name?.trim() || user.value.username,
              rows: shown.map((message) => ({
                from: message.sender,
                // A parent reads a message to their child; the recipient's own email says no "to".
                to: message.recipient_id === user_id ? "" : message.recipient,
                sentAt: sentAt.format(message.created_at),
                body:
                  message.body.length > shownBodyLength
                    ? `${message.body.slice(0, shownBodyLength)}…`
                    : message.body,
              })),
              earlier: unread.length - shown.length,
              messagesLink: new URL("/messages", root).href,
              unsubscribeLink: unsubscribe.link,
            },
          });
          // Set from the rows' own timestamps, for the same reason.
          yield* owner.exec((k) =>
            k
              .updateTable("app_private.user_secrets")
              .set({
                messages_emailed_until: sql`(select max(created_at) from app_public.messages where id = any(${unread.map((message) => message.id)}::uuid[]))`,
              })
              .where("user_id", "=", user_id),
          );
        },
        (effect) => pool.withTransaction(effect).pipe(toDatabaseError),
      ),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(Notices.layer));
}

/** A user's name as a message notice shows it: their name, or their username when it is blank. */
const displayName = (user: "sender" | "recipient") =>
  sql<string>`coalesce(nullif(trim(${sql.ref(`${user}.name`)}), ''), ${sql.ref(`${user}.username`)})`;

const Pushed = S.Struct({
  recipient_id: S.String,
  body: S.String,
  sender: S.String,
  recipient: S.String,
});

const Reader = S.Struct({
  name: S.NullOr(S.String),
  username: S.String,
  email: S.NullOr(S.String),
});

const Unread = S.Struct({
  id: S.String,
  recipient_id: S.String,
  body: S.String,
  created_at: S.Date,
  sender: S.String,
  recipient: S.String,
});

const sentAt = new Intl.DateTimeFormat("en-US", {
  timeZone: BUSINESS_TIME_ZONE,
  weekday: "short",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});
