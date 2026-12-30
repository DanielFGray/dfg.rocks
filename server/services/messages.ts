import { Effect, Context, Layer } from "effect";
import { visitorDb } from "@danielfgray/stompbox/visitor";
import { Denied } from "../../shared/api/errors.js";
import { MessageParticipant } from "../../shared/schemas.js";
import type { PublicDB } from "../visitor.js";
import * as S from "effect/Schema";

const visitor = visitorDb<PublicDB>();

/** Messages between students and staff. */
export class Messages extends Context.Service<Messages>()("dfg-rocks/messages", {
  make: Effect.sync(() => ({
    messages: Effect.fn("Messages.messages")(function* (
      values: {
        limit: number;
        offset: number;
        withUser?: string;
      },
      studentId?: string,
    ) {
      return yield* visitor.all(MessageColumns, (k) => {
        let query = k
          .selectFrom("app_public.messages")
          .selectAll()
          .orderBy("created_at", "desc")
          .limit(values.limit)
          .offset(values.offset);
        if (values.withUser) {
          query = query.where((eb) =>
            eb.or([
              eb("sender_id", "=", values.withUser!),
              eb("recipient_id", "=", values.withUser!),
            ]),
          );
        }
        if (studentId) {
          query = query.where((eb) =>
            eb.or([eb("sender_id", "=", studentId), eb("recipient_id", "=", studentId)]),
          );
        }
        return query;
      });
    }),
    createMessage: Effect.fn("Messages.createMessage")(function* (values: {
      senderId: string;
      recipientId?: string;
      body: string;
    }) {
      let recipientId = values.recipientId;
      if (!recipientId) {
        const admin = yield* visitor.maybe(S.Struct({ id: S.String }), (k) =>
          k
            .selectFrom("app_public.users")
            .select("id")
            .where((eb) => eb.or([eb("role", "=", "admin"), eb("role", "=", "teacher")]))
            .limit(1),
        );
        const staff = yield* Effect.fromOption(
          admin,
          () => new Denied({ message: "No staff user found" }),
        );
        recipientId = staff.id;
      }
      return yield* visitor.one(MessageColumns, (k) =>
        k
          .insertInto("app_public.messages")
          .values({
            sender_id: values.senderId,
            recipient_id: recipientId,
            body: values.body,
          })
          .returning(["id", "sender_id", "recipient_id", "body", "is_read", "created_at"]),
      );
    }),
    /** The accounts in `ids` the visitor may see, with the role that decides their side. */
    participants: Effect.fn("Messages.participants")(function* (ids: readonly string[]) {
      if (ids.length === 0) return [];
      return yield* visitor.all(MessageParticipant, (k) =>
        k
          .selectFrom("app_public.users")
          .select(["id", "username", "name", "role"])
          .where("id", "in", ids),
      );
    }),
    markMessageRead: Effect.fn("Messages.markMessageRead")(function* (messageId: string) {
      yield* visitor.exec((k) =>
        k.updateTable("app_public.messages").set({ is_read: true }).where("id", "=", messageId),
      );
    }),
  })),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

const MessageColumns = S.Struct({
  id: S.String,
  sender_id: S.String,
  recipient_id: S.String,
  body: S.String,
  is_read: S.Boolean,
  created_at: S.Date,
});
