import { Effect, Option, Context, Layer } from "effect";
import { Sessions } from "./sessions.js";
import { sql } from "kysely";
import { visitorDb } from "@danielfgray/stompbox/visitor";
import { OwnerPool } from "../pools.js";
import { runnerOn } from "@danielfgray/stompbox/db";
import { Forbidden, NotFound } from "@danielfgray/stompbox/http";
import { Denied } from "../../shared/api/errors.js";
import * as S from "effect/Schema";
import type { PublicDB } from "../visitor.js";
import type { DB } from "../../generated/db.js";

/** A signed-in user's own account: email addresses, deletion, and the active student. */
export class Account extends Context.Service<Account>()("dfg-rocks/account", {
  make: Effect.gen(function* () {
    // The pool is bound here, so the service's methods stay free of
    // OwnerPool in their context: handlers call them where no pool is provided.
    const owner = runnerOn<DB, never>(Effect.succeed(yield* OwnerPool));
    const sessions = yield* Sessions;
    return {
      requestDeleteAccount: Effect.fn("Account.requestDeleteAccount")(function* () {
        yield* visitor.exec(
          (k) =>
            k.selectNoFrom((eb) =>
              eb
                .fn<unknown>("app_public.request_account_deletion", [])
                .as("request_account_deletion"),
            ),
        );
      }),

      confirmDeleteAccount: Effect.fn("Account.confirmDeleteAccount")(function* (token: string) {
        const result = yield* visitor.maybe(
          S.Struct({ confirm_account_deletion: S.Boolean }),
          (k) =>
            k.selectNoFrom((eb) =>
              eb
                .fn<boolean>("app_public.confirm_account_deletion", [eb.val(token)])
                .as("confirm_account_deletion"),
            ),
        );
        return Option.exists(result, (row) => row.confirm_account_deletion);
      }),

      myEmails: Effect.fn("Account.myEmails")(function* () {
        return yield* visitor.all(
          UserEmailColumns,
          (k) =>
            k
              .selectFrom("app_public.user_emails")
              .select(["id", "email", "is_verified", "is_primary", "created_at"])
              // RLS lets an admin read every user's emails; this list is the caller's own.
              .where("user_id", "=", sql<string>`app_public.current_user_id()`)
              .orderBy("is_primary", "desc")
              .orderBy("created_at", "asc"),
        );
      }),

      addMyEmail: Effect.fn("Account.addMyEmail")(function* (email: string) {
        return yield* visitor.one(
          UserEmailColumns,
          (k) =>
            k
              .insertInto("app_public.user_emails")
              .values({ email })
              .returning(["id", "email", "is_verified", "is_primary", "created_at"]),
        );
      }),

      deleteMyEmail: Effect.fn("Account.deleteMyEmail")(function* (emailId: string) {
        const email = yield* visitor.maybe(
          S.Struct({ id: S.String, is_primary: S.Boolean }),
          (k) =>
            k
              .selectFrom("app_public.user_emails")
              .select(["id", "is_primary"])
              .where("id", "=", emailId),
        );
        if (Option.isNone(email)) {
          return yield* new NotFound({ message: "Email not found" });
        }
        if (email.value.is_primary) {
          return yield* new Denied({ message: "Cannot delete primary email" });
        }
        yield* visitor.exec((k) => k.deleteFrom("app_public.user_emails").where("id", "=", emailId));
      }),

      makePrimaryEmail: Effect.fn("Account.makePrimaryEmail")(function* (emailId: string) {
        const email = yield* visitor.maybe(
          S.Struct({ id: S.String }),
          (k) =>
            k
              .selectFrom("app_public.user_emails")
              .select(["id"])
              .where("id", "=", emailId),
        );
        if (Option.isNone(email)) {
          return yield* new NotFound({ message: "Email not found" });
        }
        yield* visitor.exec((k) =>
          k.selectNoFrom((eb) =>
            eb
              .fn<unknown>("app_public.make_email_primary", [eb.val(emailId)])
              .as("make_email_primary"),
          ),
        );
        const updated = yield* visitor.maybe(
          UserEmailColumns,
          (k) =>
            k
              .selectFrom("app_public.user_emails")
              .select(["id", "email", "is_verified", "is_primary", "created_at"])
              .where("id", "=", emailId),
        );
        if (Option.isNone(updated)) {
          return yield* new NotFound({ message: "Email not found" });
        }
        return updated.value;
      }),

      resendEmailVerification: Effect.fn("Account.resendEmailVerification")(function* (emailId: string) {
        const email = yield* visitor.maybe(
          S.Struct({ id: S.String, is_verified: S.Boolean }),
          (k) =>
            k
              .selectFrom("app_public.user_emails")
              .select(["id", "is_verified"])
              .where("id", "=", emailId),
        );
        if (Option.isNone(email)) {
          return yield* new NotFound({ message: "Email not found" });
        }
        if (email.value.is_verified) {
          return yield* new Denied({ message: "Email is already verified" });
        }
        yield* visitor.exec((k) =>
          k.selectNoFrom((eb) =>
            eb
              .fn<unknown>("app_public.resend_email_verification_code", [eb.val(emailId)])
              .as("resend_email_verification_code"),
          ),
        );
      }),

      switchActiveStudent: Effect.fn("Account.switchActiveStudent")(function* (
        sessionId: string,
        userId: string,
        studentId: string,
      ) {
        const familyMembership = yield* visitor.maybe(
          S.Struct({ user_id: S.String }),
          (k) =>
            k
              .selectFrom("app_public.family_memberships as fm_parent")
              .innerJoin(
                "app_public.family_memberships as fm_student",
                "fm_student.family_id",
                "fm_parent.family_id",
              )
              .innerJoin("app_public.users as u", "u.id", "fm_student.user_id")
              .select("fm_student.user_id")
              .where("fm_parent.user_id", "=", userId)
              .where("fm_student.user_id", "=", studentId)
              .where("fm_student.user_id", "<>", userId)
              .where("u.role", "=", "student" as const),
        );

        if (Option.isNone(familyMembership)) {
          return yield* new Forbidden({
            message: "Student is not in your family",
            reason: "access_denied",
          });
        }

        yield* sessions.updateActiveStudent(sessionId, studentId);
      }),

      verifyEmail: Effect.fn("Account.verifyEmail")(function* (token: string) {
        const secret = yield* owner.maybe(
          S.Struct({ user_email_id: S.String }),
          (k) =>
            k
              .selectFrom("app_private.user_email_secrets")
              .select("user_email_id")
              .where("verification_token", "=", token),
        );
        if (Option.isNone(secret)) {
          return yield* new Denied({ message: "Invalid or expired verification link" });
        }
        yield* owner.exec(
          (k) =>
            k.selectNoFrom((eb) =>
              eb
                .fn<unknown>("app_public.verify_email", [
                  sql`${secret.value.user_email_id}::uuid`,
                  eb.val(token),
                ])
                .as("verify_email"),
            ),
        );
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(Sessions.layer));
}

const UserEmailColumns = S.Struct({
  id: S.String,
  email: S.String,
  is_verified: S.Boolean,
  is_primary: S.Boolean,
  created_at: S.Date,
});

const visitor = visitorDb<PublicDB>();