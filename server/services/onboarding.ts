import { Effect, Context, Layer, Option } from "effect";
import { isDatabaseError } from "@danielfgray/stompbox/db";
import { sql } from "kysely";
import { visitorDb } from "@danielfgray/stompbox/visitor";
import { StudentProfiles } from "./studentProfiles.js";
import { FinishOnboardingPayload, OnboardingState } from "../../shared/api/onboarding.js";
import { AccountRole } from "../../shared/schemas.js";
import { Conflict } from "@danielfgray/stompbox/http";
import * as S from "effect/Schema";
import type { PublicDB } from "../visitor.js";

const visitor = visitorDb<PublicDB>();

/**
 * Whether a person still has onboarding to do. Staff never do; accounts made before
 * onboarding existed were marked onboarded by the migration that added it.
 */
export const needsOnboarding = (user: { role: AccountRole; onboarded_at: Date | null }) =>
  user.onboarded_at === null && (user.role === "student" || user.role === "parent");

/** First-login onboarding for the signed-in user. Its methods run as the visitor. */
export class Onboarding extends Context.Service<Onboarding>()("dfg-rocks/onboarding", {
  make: Effect.gen(function* () {
    const profiles = yield* StudentProfiles;

    /** The staff invitation that made the account, when one did. */
    const invitationFor = Effect.fn("Onboarding.invitationFor")(function* (userId: string) {
      const invitation = yield* visitor.maybe(
        InvitationRow,
        (k) =>
          k
            .selectFrom("app_public.family_invitations as invitation")
            .leftJoin("app_public.users as inviter", "inviter.id", "invitation.invited_by")
            .select(["inviter.name as inviterName", "invitation.message"])
            .where("invitation.user_id", "=", userId)
            .where("invitation.family_id", "is", null),
      );
      return Option.getOrNull(invitation);
    });

    return {
      state: Effect.fn("Onboarding.state")(function* (userId: string) {
        const user = yield* visitor.one(
          UserStateRow,
          (k) =>
            k
              .selectFrom("app_public.users as u")
              .select(["u.name", "u.username", "u.role"])
              .select(
                sql<boolean>`coalesce(app_public.users_has_password(u), false)`.as("hasPassword"),
              )
              .where("u.id", "=", userId),
        );

        return {
          name: user.name ?? "",
          username: user.username,
          role: user.role,
          hasPassword: user.hasPassword,
          invitation: yield* invitationFor(userId),
          profile: yield* profiles.read(userId),
        } satisfies OnboardingState;
      }),

      /**
       * Saves the answers and marks the account onboarded, all in the caller's visitor
       * transaction: a refused username saves nothing, the password included.
       */
      finish: Effect.fn("Onboarding.finish")(function* (
        userId: string,
        answers: FinishOnboardingPayload,
      ) {
        const user = Option.getOrNull(
          yield* visitor.maybe(
            UserOnboardRow,
            (k) =>
              k
                .selectFrom("app_public.users")
                .select(["role", "onboarded_at"])
                .where("id", "=", userId),
          ),
        );
        // Settings is where a finished account edits itself.
        if (!user || !needsOnboarding(user)) {
          return yield* new Conflict({
            message: "Onboarding is already finished",
            reason: "already_exists",
          });
        }
        yield* visitor
          .exec((k) =>
            k
              .updateTable("app_public.users")
              .set({ name: answers.name.trim(), username: answers.username })
              .where("id", "=", userId),
          )
          .pipe(
            Effect.catchIf(
              // The database's unique-constraint refusal is the username being taken.
              (error) =>
                isDatabaseError(error) &&
                Option.exists(error.report, (report) => report.code === "23505"),
              () => new Conflict({ message: "That username is taken", reason: "already_exists" }),
            ),
          );

        if (answers.password !== undefined) {
          const row = Option.getOrNull(
            yield* visitor.maybe(
              SetPasswordRow,
              (k) =>
                k.selectNoFrom((eb) =>
                  eb
                    .fn<boolean>("app_public.set_initial_password", [eb.val(answers.password)])
                    .as("set"),
                ),
            ),
          );
          if (!row?.set) {
            return yield* new Conflict({
              message: "Your account already has a password; change it in Settings",
              reason: "already_exists",
            });
          }
        }
        if (answers.profile !== undefined) yield* profiles.save(userId, answers.profile);
        yield* visitor.exec((k) =>
          k.selectNoFrom((eb) => eb.fn<void>("app_public.finish_onboarding", []).as("finish")),
        );
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(StudentProfiles.layer));
}

const InvitationRow = S.Struct({
  inviterName: S.NullOr(S.String),
  message: S.NullOr(S.String),
});

const UserStateRow = S.Struct({
  name: S.NullOr(S.String),
  username: S.String,
  role: AccountRole,
  hasPassword: S.Boolean,
});

const UserOnboardRow = S.Struct({
  role: AccountRole,
  onboarded_at: S.NullOr(S.Date),
});

const SetPasswordRow = S.Struct({
  set: S.Boolean,
});
