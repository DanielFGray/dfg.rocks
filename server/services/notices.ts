import { Config, Context, Effect, Layer, Option, Schema as S } from "effect";
import { sql } from "kysely";
import { visitorDb } from "@danielfgray/stompbox/visitor";
import { runnerOn } from "@danielfgray/stompbox/db";
import { OwnerPool } from "../pools.js";
import type { PublicDB } from "../visitor.js";
import type { DB } from "../../generated/db.js";
import { NoticeChannel, NoticeKind, type NoticeSetting } from "../../shared/notices.js";
import type { UnsubscribeQuery } from "../../shared/api/notices.js";
import { Denied } from "../../shared/api/errors.js";

const visitor = visitorDb<PublicDB>();

/**
 * Notice settings: each kind of notice reaches a user by each channel unless the user turned that
 * pair off, in settings or by the unsubscribe link in a notice email.
 */
export class Notices extends Context.Service<Notices>()("dfg-rocks/notices", {
  make: Effect.gen(function* () {
    // The pool is bound here, so the methods stay free of OwnerPool in their context.
    const pool = yield* OwnerPool;
    const owner = runnerOn<DB, never>(Effect.succeed(pool));
    const rootUrl = Config.NonEmptyString("VITE_ROOT_URL");

    return {
      /** The visitor's settings: every kind by every channel. */
      mySettings: Effect.fn("Notices.mySettings")(function* () {
        const off = yield* visitor.all(OptOut, (k) =>
          k.selectFrom("app_public.notice_opt_outs").select(["kind", "channel"]),
        );
        return allPairs.map(({ kind, channel }): NoticeSetting => ({
          kind,
          channel,
          enabled: !off.some((pair) => pair.kind === kind && pair.channel === channel),
        }));
      }),

      /** Turns one of the visitor's notices on or off. */
      setMySetting: Effect.fn("Notices.setMySetting")(function* (setting: NoticeSetting) {
        if (setting.enabled) {
          yield* visitor.exec((k) =>
            k
              .deleteFrom("app_public.notice_opt_outs")
              .where("kind", "=", setting.kind)
              .where("channel", "=", setting.channel),
          );
        } else {
          yield* visitor.exec((k) =>
            k
              .insertInto("app_public.notice_opt_outs")
              .values({ kind: setting.kind, channel: setting.channel })
              .onConflict((oc) => oc.doNothing()),
          );
        }
        return setting;
      }),

      /** Turns a notice off for the user an unsubscribe link names, when its token matches. */
      unsubscribe: Effect.fn("Notices.unsubscribe")(function* (link: UnsubscribeQuery) {
        const { done } = yield* owner.one(S.Struct({ done: S.Boolean }), (k) =>
          k.selectNoFrom(
            sql<boolean>`app_private.unsubscribe_notice(${link.user}::uuid, ${link.kind}, ${link.channel}, ${link.token})`.as(
              "done",
            ),
          ),
        );
        if (!done) {
          return yield* new Denied({
            message: "This unsubscribe link is not valid. Change your notices in Settings.",
          });
        }
      }),

      /** Whether `userId` gets `kind` by `channel`. For the worker, which sends as the owner. */
      isOn: Effect.fn("Notices.isOn")(function* (
        userId: string,
        kind: NoticeKind,
        channel: NoticeChannel,
      ) {
        const off = yield* owner.maybe(S.Struct({ kind: S.String }), (k) =>
          k
            .selectFrom("app_public.notice_opt_outs")
            .select("kind")
            .where("user_id", "=", userId)
            .where("kind", "=", kind)
            .where("channel", "=", channel),
        );
        return Option.isNone(off);
      }),

      /**
       * The unsubscribe link for the footer of a `kind` notice email to `userId`, and the
       * List-Unsubscribe headers that let a mailbox provider turn it off in one click (RFC 8058).
       */
      unsubscribeEmail: Effect.fn("Notices.unsubscribeEmail")(function* (
        userId: string,
        kind: NoticeKind,
      ) {
        const { notice_token } = yield* owner.one(S.Struct({ notice_token: S.String }), (k) =>
          k
            .selectFrom("app_private.user_secrets")
            .select("notice_token")
            .where("user_id", "=", userId),
        );
        const root = yield* rootUrl.pipe(Effect.orDie);
        const query = new URLSearchParams({
          user: userId,
          kind,
          channel: "email",
          token: notice_token,
        }).toString();
        return {
          link: new URL(`/unsubscribe?${query}`, root).href,
          headers: {
            "List-Unsubscribe": `<${new URL(`/api/notices/unsubscribe?${query}`, root).href}>`,
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          },
        };
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

/** An opt-out row. The table's checks hold the same kinds and channels as NoticeKind and NoticeChannel. */
const OptOut = S.Struct({ kind: S.String, channel: S.String });

const allPairs = NoticeKind.literals.flatMap((kind) =>
  NoticeChannel.literals.map((channel) => ({ kind, channel })),
);
