import { Effect, Option, Context, Layer } from "effect";
import { makeAddJob } from "../addJob.js";
import { sql } from "kysely";
import { needsOnboarding } from "./onboarding.js";
import type { UserRow } from "./users.js";
import { Users } from "./users.js";
import { Unauthorized } from "@danielfgray/stompbox/http";
import { Denied } from "../../shared/api/errors.js";
import { Sessions } from "./sessions.js";
import { visitorDb } from "@danielfgray/stompbox/visitor";
import { OwnerPool } from "../pools.js";
import { runnerOn, toDatabaseError } from "@danielfgray/stompbox/db";
import * as S from "effect/Schema";
import { AccountRole } from "../../shared/schemas.js";
import type { DB } from "../../generated/db.js";

const visitor = visitorDb<DB>();

/**
 * Authentication service.
 */
export class Auth extends Context.Service<Auth>()("dfg-rocks/auth", {
  make: Effect.gen(function* () {
    // The pool is bound here, so the service's methods stay free of
    // OwnerPool in their context: handlers call them where no pool is provided.
    const pool = yield* OwnerPool;
    const owner = runnerOn<DB, never>(Effect.succeed(pool));
    const addJob = makeAddJob(pool);
    const inOwnerTransaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      pool.withTransaction(effect).pipe(toDatabaseError);
    const users = yield* Users;
    const sessions = yield* Sessions;

    const me = Effect.fn("Auth.me")(function* (
      sessionId: string,
      userId: string,
      knownActiveStudentId?: string | null,
    ) {
      const profile = yield* visitor.maybe(
        ProfileRow,
        (k) =>
          k
            .selectFrom("app_public.users")
            .select(["id", "username", "name", "role", "is_verified", "onboarded_at"])
            .select((eb) =>
              eb
                .selectFrom("app_public.user_emails")
                .select("email")
                .whereRef("app_public.user_emails.user_id", "=", "app_public.users.id")
                .orderBy("is_primary", "desc")
                .orderBy("is_verified", "desc")
                .orderBy("id", "desc")
                .limit(1)
                .as("email"),
            )
            .where("id", "=", userId),
      );

      const userResult = Option.match(profile, {
        onNone: () => null,
        onSome: (p) => ({
          id: p.id,
          username: p.username,
          name: p.name ?? "",
          email: p.email ?? "",
          role: p.role,
          is_verified: p.is_verified,
        }),
      });

      const isParent = userResult?.role === "parent";

      const payerRelation = Option.isSome(profile)
        ? yield* visitor.one(PayerRelationRow, (k) =>
            k.selectNoFrom(() => [sql<string>`app_public.payer_relation()`.as("relation")]),
          )
        : null;
      const isPayer = payerRelation?.relation === "self" || payerRelation?.relation === "billing_contact";

      const familyStudents =
        isParent && Option.isSome(profile)
          ? yield* visitor.all(
              FamilyStudentRow,
              (k) =>
                k
                  .selectFrom("app_public.family_memberships as fm_parent")
                  .innerJoin(
                    "app_public.family_memberships as fm_student",
                    "fm_student.family_id",
                    "fm_parent.family_id",
                  )
                  .innerJoin("app_public.users as u", "u.id", "fm_student.user_id")
                  .select(["u.id", "u.username", "u.name", "u.role", "u.is_verified"])
                  .select((eb) =>
                    eb
                      .selectFrom("app_public.user_emails")
                      .select("email")
                      .whereRef("app_public.user_emails.user_id", "=", "u.id")
                      .orderBy("is_primary", "desc")
                      .orderBy("id", "desc")
                      .limit(1)
                      .as("email"),
                  )
                  .where("fm_parent.user_id", "=", userId)
                  .where("fm_student.user_id", "<>", userId)
                  .where("u.role", "=", "student" as const),
            )
          : [];

      const activeStudentId =
        knownActiveStudentId !== undefined
          ? knownActiveStudentId
          : Option.getOrUndefined(
              yield* owner.maybe(
                ActiveStudentIdRow,
                (k) =>
                  k
                    .selectFrom("app_private.sessions")
                    .select("active_student_id")
                    .where("id", "=", sessionId),
              ),
            )?.active_student_id;

      const activeStudentRow =
        activeStudentId && isParent
          ? yield* visitor.maybe(
              ActiveStudentRow,
              (k) =>
                k
                  .selectFrom("app_public.users")
                  .select(["id", "username", "name"])
                  .where("id", "=", activeStudentId),
            )
          : Option.none<typeof ActiveStudentRow.Type>();

      return {
        user: userResult,
        needsOnboarding: Option.match(profile, {
          onNone: () => false,
          onSome: (p) => needsOnboarding(p),
        }),
        isParent,
        isPayer,
        familyStudents: familyStudents.map((s) => ({
          id: s.id,
          username: s.username,
          name: s.name ?? "",
          email: s.email ?? "",
          role: s.role,
          is_verified: s.is_verified,
        })),
        activeStudentId,
        activeStudent: Option.match(activeStudentRow, {
          onNone: () => null,
          onSome: (student) => ({
            id: student.id,
            username: student.username,
            name: student.name ?? "",
          }),
        }),
      };
    });

    return {
      login: Effect.fn("Auth.login")(function* ({ id, password }: { id: string; password: string }) {
        const session = yield* owner.maybe(
          LoginRow,
          (k) =>
            k
              .with("s", (qb) =>
                qb
                  .selectFrom((eb) =>
                    eb
                      .fn<{
                        id: string;
                        user_id: string;
                      }>("app_private.login", [eb.val(id), eb.val(password)])
                      .as("s"),
                  )
                  .select(["s.id", "s.user_id"])
                  .where("s.user_id", "is not", null),
              )
              .selectFrom("s")
              .innerJoin("app_public.users as u", "u.id", "s.user_id")
              .select(["s.id", "s.user_id", "u.username", "u.role", "u.name", "u.is_verified"]),
        );
        if (Option.isNone(session)) {
          return yield* new Unauthorized({ message: "Invalid credentials" });
        }

        const createdSession = yield* sessions.issueTokenForSession(session.value.id);

        return { user: session.value, ...createdSession };
      }),

      logout: Effect.fn("Auth.logout")(function* (cookieId?: string) {
        if (!cookieId) {
          return;
        }

        yield* sessions.deleteSession(cookieId);
      }),

      forgotPassword: Effect.fn("Auth.forgotPassword")(function* ({ email }: { email: string }) {
        yield* owner.exec(
          (k) =>
            k.selectNoFrom((eb) =>
              eb.fn<unknown>("app_public.forgot_password", [eb.val(email)]).as("forgot_password"),
            ),
        );
      }),

      resetPassword: Effect.fn("Auth.resetPassword")(function* ({
        token,
        password,
      }: {
        token: string;
        password: string;
      }) {
        const session = yield* owner.maybe(
          ResetPasswordRow,
          (k) =>
            k
              .with("uid", (qb) =>
                qb
                  .selectFrom("app_private.user_secrets")
                  .select("user_id")
                  .where("reset_password_token", "=", token),
              )
              .with("s", (qb) =>
                qb
                  .selectFrom((eb) =>
                    eb
                      .fn<{
                        id: string;
                        user_id: string;
                      }>("app_private.reset_password", [
                        eb.selectFrom("uid").select("user_id"),
                        eb.val(token),
                        eb.val(password),
                      ])
                      .as("s"),
                  )
                  .selectAll()
                  .where("s.user_id", "is not", null),
              )
              .selectFrom("s")
              .select(["id", "user_id"]),
        );
        if (Option.isNone(session)) {
          return yield* new Denied({ message: "Invalid or expired token" });
        }

        const freshSession = yield* sessions.issueTokenForSession(session.value.id);

        return { token: freshSession.token, expiresAt: freshSession.expiresAt };
      }),
      generateMagicLink: Effect.fn("Auth.generateMagicLink")(function* (email: string) {
        yield* owner.exec(
          (k) =>
            k.selectNoFrom((eb) =>
              eb
                .fn<unknown>("app_private.generate_magic_link", [sql`${email}::citext`])
                .as("generate_magic_link"),
            ),
        );
      }),

      consumeMagicLink: Effect.fn("Auth.consumeMagicLink")(function* (token: string) {
        return yield* inOwnerTransaction(
          Effect.gen(function* () {
            const user = yield* Effect.fromOption(
              yield* owner.maybe(
                MagicLinkUserRow,
                (k) =>
                  k
                    .selectFrom(sql<UserRow>`app_private.verify_magic_link(${token})`.as("u"))
                    .selectAll(),
              ),
              () => new Denied({ message: "Invalid or expired magic link" }),
            );
            // generate_magic_link only mails a verified address, so the account is already
            // verified. The user's other addresses stay as they are: this link proves none of them.
            return yield* users.sessionFromUser({ ...user, name: user.name ?? "" });
          }),
        );
      }),

      me,

      resendVerification: Effect.fn("Auth.resendVerification")(function* (userId: string) {
        const email = yield* visitor.maybe(
          UserEmailIdRow,
          (k) =>
            k
              .selectFrom("app_public.user_emails")
              .select("id")
              .where("user_id", "=", userId)
              .where("is_verified", "=", false)
              .orderBy("is_primary", "desc")
              .orderBy("created_at", "asc")
              .limit(1),
        );

        if (Option.isSome(email)) {
          yield* addJob("user_emails__send_verification", {
            id: email.value.id,
          });
        }
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(Users.layer, Sessions.layer)),
  );
}

const ProfileRow = S.Struct({
  id: S.String,
  username: S.String,
  name: S.NullOr(S.String),
  role: AccountRole,
  is_verified: S.Boolean,
  onboarded_at: S.NullOr(S.Date),
  email: S.NullOr(S.String),
});

const FamilyStudentRow = S.Struct({
  id: S.String,
  username: S.String,
  name: S.NullOr(S.String),
  role: AccountRole,
  is_verified: S.Boolean,
  email: S.NullOr(S.String),
});

const PayerRelationRow = S.Struct({ relation: S.String });

const ActiveStudentIdRow = S.Struct({
  active_student_id: S.NullOr(S.String),
});

const ActiveStudentRow = S.Struct({
  id: S.String,
  username: S.String,
  name: S.NullOr(S.String),
});

const LoginRow = S.Struct({
  id: S.String,
  user_id: S.String,
  username: S.String,
  role: AccountRole,
  name: S.NullOr(S.String),
  is_verified: S.Boolean,
});

const ResetPasswordRow = S.Struct({
  id: S.String,
  user_id: S.String,
});

const MagicLinkUserRow = S.Struct({
  id: S.String,
  username: S.String,
  name: S.NullOr(S.String),
  role: AccountRole,
  is_verified: S.Boolean,
});

const UserEmailIdRow = S.Struct({
  id: S.String,
});