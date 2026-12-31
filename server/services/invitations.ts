import { Config, Context, Effect, Layer, Option, Schema } from "effect";
import { sql } from "kysely";
import { makeAddJob } from "../addJob.js";
import type { FamilyInviteRole } from "../../shared/schemas.js";
import { AccountRole } from "../../shared/schemas.js";
import type { InviteAccountResult } from "../../shared/api/invitations.js";
import { type UserRow, Users } from "./users.js";
import { visitorDb } from "@danielfgray/stompbox/visitor";
import { OwnerPool } from "../pools.js";
import { runnerOn, toDatabaseError } from "@danielfgray/stompbox/db";
import type { PublicDB } from "../visitor.js";
import type { DB } from "../../generated/db.js";
import { Denied } from "../../shared/api/errors.js";

const visitor = visitorDb<PublicDB>();

/**
 * Invitations and their email. An account invitation (a family_invitations row with no family)
 * belongs to an account an invitation created; following its link verifies the address and logs
 * in. A row with a family offers to join that family. Design: docs/design/account-invitations.md.
 */
export class Invitations extends Context.Service<Invitations>()("dfg-rocks/invitations", {
  make: Effect.gen(function* () {
    const users = yield* Users;
    // The pool is bound here: the worker task runs where no pool is provided,
    // and `claim` queues its session on the same pool's transaction.
    const pool = yield* OwnerPool;
    const owner = runnerOn<DB, never>(Effect.succeed(pool));
    const addJob = makeAddJob(pool);
    const inOwnerTransaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      pool.withTransaction(effect).pipe(toDatabaseError);
    const rootUrl = Config.NonEmptyString("VITE_ROOT_URL");

    /**
     * An account invitation's link and text, or None when claim_account_invitation would refuse
     * it: the account is claimed or the invitation has expired.
     */
    const accountInvitationMail = (id: string) =>
      owner.maybe(
        AccountInvitationMailRow,
        (k) =>
          k
            .selectFrom("app_public.family_invitations as invitation")
            .innerJoin("app_public.users as invitee", "invitee.id", "invitation.user_id")
            .innerJoin("app_public.user_emails as address", "address.user_id", "invitee.id")
            .innerJoin(
              "app_private.user_email_secrets as secret",
              "secret.user_email_id",
              "address.id",
            )
            .leftJoin("app_public.users as inviter", "inviter.id", "invitation.invited_by")
            .select([
              "address.email",
              "secret.verification_token as token",
              "invitee.name as invitee_name",
              "inviter.name as inviter_name",
              "invitation.message",
            ])
            .where("invitation.id", "=", id)
            .where("invitation.family_id", "is", null)
            .where("invitation.expires_at", ">", sql<Date>`now()`)
            .where("invitee.is_verified", "=", false)
            .where("address.is_verified", "=", false)
            .where("secret.verification_token", "is not", null),
      );

    /**
     * Tells someone who already has an account that a family offer waits for them. A QR
     * invitation has no account, and an unclaimed account's login link is its notice.
     */
    const sendFamilyOffer = Effect.fnUntraced(function* (id: string) {
      const offer = yield* owner.maybe(FamilyOfferRow, (k) =>
        k
          .selectFrom("app_public.family_invitations as invitation")
          .innerJoin("app_public.users as invitee", "invitee.id", "invitation.user_id")
          .innerJoin("app_public.families as family", "family.id", "invitation.family_id")
          .leftJoin("app_public.users as inviter", "inviter.id", "invitation.invited_by")
          .select(["invitation.email", "family.name as family_name", "inviter.name as inviter_name"])
          .where("invitation.id", "=", id)
          .where((eb) =>
            eb.or([
              eb("invitee.is_verified", "=", true),
              eb.not(
                eb.exists(
                  eb
                    .selectFrom("app_public.family_invitations as account")
                    .select("account.id")
                    .whereRef("account.user_id", "=", "invitee.id")
                    .where("account.family_id", "is", null),
                ),
              ),
            ]),
          ),
      );
      if (Option.isNone(offer) || !offer.value.email) return;
      const { email, family_name, inviter_name } = offer.value;
      yield* addJob("send_email", {
        options: { to: email, subject: `You're invited to join ${family_name} on DFG Portal` },
        template: "invitation.mjml",
        variables: {
          familyName: family_name,
          inviterName: inviter_name ?? "",
          loginLink: new URL("/dashboard", yield* rootUrl).toString(),
        },
      });
    });

    return {
      /** The worker task the family_invitations insert trigger and resends queue. */
      sendInvitation: Effect.fn("Invitations.sendInvitation")(function* ({
        id,
      }: typeof SendInvitation.Type) {
        const isAccount = Option.isSome(
          yield* owner.maybe(
            IdRow,
            (k) =>
              k
                .selectFrom("app_public.family_invitations")
                .select("id")
                .where("id", "=", id)
                .where("family_id", "is", null),
          ),
        );
        if (!isAccount) return yield* sendFamilyOffer(id);
        const mail = yield* accountInvitationMail(id);
        if (Option.isNone(mail))
          return yield* Effect.logInfo("Invitation already claimed or expired");
        const { email, token, invitee_name, inviter_name, message } = mail.value;
        const link = new URL("/invite", yield* rootUrl);
        link.search = new URLSearchParams({ id, token: token ?? "" }).toString();
        yield* addJob("send_email", {
          options: {
            to: email,
            subject: inviter_name
              ? `${inviter_name} invited you to DFG Portal`
              : "You're invited to DFG Portal",
          },
          template: "account_invitation.mjml",
          variables: {
            inviteeName: invitee_name ?? "",
            inviterName: inviter_name ?? "",
            message: message ?? "",
            loginLink: link.toString(),
          },
        });
      }),

      /**
       * Creates the account and queues its email, or names the account that already holds the
       * address. The SQL function refuses that address too, for a race between two staff.
       */
      inviteAccount: Effect.fn("Invitations.inviteAccount")(function* (values: {
        name: string;
        email: string;
        role: FamilyInviteRole;
        familyId?: string;
        message?: string;
      }) {
        const holder = yield* visitor.maybe(
          InvitedPersonRow,
          (k) =>
            k
              .selectFrom("app_public.user_emails as address")
              .innerJoin("app_public.users as u", "u.id", "address.user_id")
              .select(["u.id", "u.username", "u.name"])
              .where("address.email", "=", sql<string>`${values.email.trim()}::citext`)
              .limit(1),
        );
        if (Option.isSome(holder)) {
          return {
            _tag: "EmailTaken",
            person: { ...holder.value, name: holder.value.name ?? null },
          } satisfies InviteAccountResult;
        }
        const person = yield* visitor.one(
          InvitedPersonRow,
          (k) =>
            k
              .selectFrom(
                sql<{
                  id: string;
                  username: string;
                  name: string | null;
                }>`app_public.invite_account(${values.name}, ${values.email.trim()}::citext, ${values.role}::app_public.user_role, ${values.familyId ?? null}::uuid, ${values.message ?? null})`.as(
                  "u",
                ),
              )
              .select(["u.id", "u.username", "u.name"]),
        );
        return { _tag: "Invited", person } satisfies InviteAccountResult;
      }),

      /** Invited accounts whose owner has not followed the link, newest first. */
      pendingInvitations: Effect.fn("Invitations.pendingInvitations")(function* () {
        return yield* visitor.all(PendingInvitationRow, (k) =>
          k
            .selectFrom("app_public.family_invitations as invitation")
            .innerJoin("app_public.users as invitee", "invitee.id", "invitation.user_id")
            .leftJoin("app_public.users as inviter", "inviter.id", "invitation.invited_by")
            .select((eb) => [
              "invitation.id",
              "invitee.id as user_id",
              "invitee.name",
              "invitee.username",
              "inviter.name as invited_by_name",
              "invitation.created_at",
              "invitation.expires_at",
              eb
                .selectFrom("app_public.user_emails")
                .select("email")
                .whereRef("user_id", "=", "invitee.id")
                .orderBy("created_at")
                .limit(1)
                .as("email"),
            ])
            .where("invitation.family_id", "is", null)
            .where("invitee.is_verified", "=", false)
            .orderBy("invitation.created_at", "desc"),
        );
      }),

      /** The family offers waiting for the signed-in person's answer. */
      joinRequests: Effect.fn("Invitations.joinRequests")(function* () {
        return yield* visitor.all(JoinRequestRow, (k) =>
          k
            .selectFrom(
              sql<typeof JoinRequestRow.Type>`app_public.my_join_requests()`.as("request"),
            )
            .selectAll(),
        );
      }),

      join: Effect.fn("Invitations.join")(function* (id: string) {
        yield* visitor.exec((k) =>
          k.selectNoFrom((eb) =>
            eb.fn<unknown>("app_public.accept_invitation_to_family", [eb.val(id)]).as("join"),
          ),
        );
      }),

      decline: Effect.fn("Invitations.decline")(function* (id: string) {
        yield* visitor.exec((k) =>
          k.selectNoFrom((eb) =>
            eb.fn<unknown>("app_public.decline_family_invitation", [eb.val(id)]).as("decline"),
          ),
        );
      }),

      resendInvitation: Effect.fn("Invitations.resendInvitation")(function* (id: string) {
        yield* visitor.exec((k) =>
          k.selectNoFrom((eb) =>
            eb.fn<unknown>("app_public.resend_account_invitation", [eb.val(id)]).as("resend"),
          ),
        );
      }),

      /** What the invitation page shows before the person continues. Uses nothing up. */
      preview: Effect.fn("Invitations.preview")(function* (id: string, token: string) {
        const mail = yield* accountInvitationMail(id);
        if (Option.isNone(mail) || mail.value.token !== token) return Option.none();
        return Option.some({
          name: mail.value.invitee_name,
          inviterName: mail.value.inviter_name,
          message: mail.value.message,
        });
      }),

      /** Verifies the invited address and starts a session for its account. */
      claim: Effect.fn("Invitations.claim")(function* (id: string, token: string) {
        return yield* inOwnerTransaction(
          Effect.gen(function* () {
            const user = yield* Effect.fromOption(
              yield* owner.maybe(
                ClaimedUserRow,
                (k) =>
                  k
                    .selectFrom(
                      sql<UserRow>`app_private.claim_account_invitation(${id}::uuid, ${token})`.as(
                        "u",
                      ),
                    )
                    .selectAll()
                    .where("u.id", "is not", null),
              ),
              () =>
                new Denied({
                  message: "This invitation link is invalid, expired, or already used",
                }),
            );
            return yield* users.sessionFromUser({ ...user, name: user.name ?? "" });
          }),
        );
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(Users.layer));
}

export const SendInvitation = Schema.Struct({ id: Schema.String });

const AccountInvitationMailRow = Schema.Struct({
  email: Schema.String,
  token: Schema.NullOr(Schema.String),
  invitee_name: Schema.NullOr(Schema.String),
  inviter_name: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
});

const FamilyOfferRow = Schema.Struct({
  email: Schema.NullOr(Schema.String),
  family_name: Schema.String,
  inviter_name: Schema.NullOr(Schema.String),
});

const JoinRequestRow = Schema.Struct({
  id: Schema.String,
  family_name: Schema.String,
  inviter_name: Schema.NullOr(Schema.String),
});

const IdRow = Schema.Struct({
  id: Schema.String,
});

const InvitedPersonRow = Schema.Struct({
  id: Schema.String,
  username: Schema.String,
  name: Schema.NullOr(Schema.String),
});

const PendingInvitationRow = Schema.Struct({
  id: Schema.String,
  user_id: Schema.String,
  name: Schema.NullOr(Schema.String),
  username: Schema.String,
  invited_by_name: Schema.NullOr(Schema.String),
  created_at: Schema.Date,
  expires_at: Schema.NullOr(Schema.Date),
  email: Schema.NullOr(Schema.String),
});

const ClaimedUserRow = Schema.Struct({
  id: Schema.String,
  username: Schema.String,
  name: Schema.NullOr(Schema.String),
  role: AccountRole,
  is_verified: Schema.Boolean,
});
