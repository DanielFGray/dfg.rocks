import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer, Schema } from "effect";
import { sql } from "kysely";
import { databaseLayer } from "../databaseLayer.js";
import { ownerDb } from "@danielfgray/stompbox/visitor";
import type { DB } from "../../generated/db.js";
import { AccountMail } from "../../worker/accountMail.js";

const owner = ownerDb<DB>();

const runId = Math.random().toString(36).slice(2, 8);

/** A new account whose one address is not verified; gives that address's id. */
const createUnverifiedUser = Effect.fn(function* (email: string) {
  const { user_id: userId } = yield* owner.one(Schema.Struct({ user_id: Schema.String }), (k) =>
    k.selectNoFrom(
      sql<string>`(
        select id from app_private.really_create_user(
          ${`mail_${runId}`}::citext, null, null, false, ${email}::citext, 'password123')
      )`.as("user_id"),
    ),
  );
  const { id } = yield* owner.one(Schema.Struct({ id: Schema.String }), (k) =>
    k.selectFrom("app_public.user_emails").select("id").where("user_id", "=", userId),
  );
  return id;
});

const queuedMails = (email: string) =>
  Effect.map(
    owner.one(Schema.Struct({ count: Schema.Finite }), (k) =>
      k.selectNoFrom(
        sql<number>`(
          select count(*)::int
            from graphile_worker._private_jobs jobs
            join graphile_worker._private_tasks tasks on tasks.id = jobs.task_id
           where tasks.identifier = 'send_email'
             and jobs.payload -> 'options' ->> 'to' = ${email}
        )`.as("count"),
      ),
    ),
    (row) => row.count,
  );

describe("account mail", () => {
  it.layer(
    AccountMail.layer.pipe(
      Layer.provideMerge(databaseLayer),
      // The service reads the site's address when it sends, not when it is built.
      Layer.provideMerge(
        ConfigProvider.layerAdd(
          ConfigProvider.fromUnknown({ VITE_ROOT_URL: "https://example.com" }),
        ),
      ),
    ),
  )("AccountMail service", (it) => {
    it.effect("sends a verification email at most once in three minutes", () =>
      Effect.gen(function* () {
        const email = `resend_${runId}@example.com`;
        const id = yield* createUnverifiedUser(email);
        const mail = yield* AccountMail;
        const send = mail.sendVerification({ id });

        yield* send;
        yield* send;
        expect(yield* queuedMails(email)).toBe(1);

        // The database clock decides the cooldown, so age the stored send time.
        yield* owner.exec((k) =>
          k
            .updateTable("app_private.user_email_secrets")
            .set({ verification_email_sent_at: sql`now() - interval '4 minutes'` })
            .where("user_email_id", "=", id),
        );
        yield* send;
        expect(yield* queuedMails(email)).toBe(2);
      }),
    );
  });
});
