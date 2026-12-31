import { Effect, Context, Layer, Option } from "effect";
import { sql } from "kysely";
import * as S from "effect/Schema";
import { FamilyInviteRole, AccountRole } from "../../shared/schemas.js";
import { type UserRow, Users } from "./users.js";
import type { StudentInstrument } from "../../shared/studentProfile.js";
import { ownerDb, visitorDb } from "@danielfgray/stompbox/visitor";
import type { PublicDB } from "../visitor.js";
import type { DB } from "../../generated/db.js";
import { Forbidden, NotFound } from "@danielfgray/stompbox/http";
import { Denied } from "../../shared/api/errors.js";

const owner = ownerDb<DB>();
const visitor = visitorDb<PublicDB>();

type ChildRowInput = { readonly id: string; readonly username: string; readonly name: string | null; readonly role: string; readonly is_verified: boolean };

/** Families, their members and invitations. */
export class Families extends Context.Service<Families>()("dfg-rocks/families", {
  make: Effect.gen(function* () {
    const users = yield* Users;

    return {
      createChild: Effect.fn("Families.createChild")(function* (
        name: string,
        instruments: readonly StudentInstrument[] = [],
      ) {
        const child = yield* visitor.one(ChildRow, (k) =>
          k
            .selectFrom(sql<ChildRowInput>`app_public.add_my_child(${name}, ${JSON.stringify(
              instruments,
            )}::jsonb)`.as("child"))
            .selectAll(),
        );

        return {
          id: child.id,
          username: child.username,
          name: child.name ?? "",
          role: yield* S.decodeUnknownEffect(AccountRole)(child.role).pipe(Effect.orDie),
          is_verified: child.is_verified,
        };
      }),

      family: Effect.fn("Families.family")(function* (userId: string) {
        const membership = yield* visitor
          .maybe(MembershipRow, (k) =>
            k
              .selectFrom("app_public.family_memberships as fm")
              .innerJoin("app_public.families as f", "f.id", "fm.family_id")
              .select(["f.id", "f.slug", "f.name", "f.description", "fm.is_owner", "fm.is_billing_contact"])
              .where("fm.user_id", "=", userId),
          )
          .pipe(Effect.flatMap(Option.match({
            onNone: () => Effect.fail(new NotFound({ message: "Family not found" })),
            onSome: Effect.succeed,
          })));

        const members = yield* visitor.all(MemberRow, (k) =>
          k
            .selectFrom("app_public.family_memberships as fm")
            .innerJoin("app_public.users as u", "u.id", "fm.user_id")
            .select([
              "u.id", "u.username", "u.name", "u.role", "u.is_verified",
              "fm.is_owner", "fm.is_billing_contact",
            ])
            .where("fm.family_id", "=", membership.id),
        );

        const invitations = yield* owner.all(InvitationRow, (k) =>
          k
            .selectFrom("app_public.family_invitations")
            .select(["id", "email", "invited_role", "code", "expires_at"])
            .where("family_id", "=", membership.id),
        );

        return {
          id: membership.id,
          slug: membership.slug,
          name: membership.name,
          description: membership.description ?? null,
          members: members.map((m) => ({
            id: m.id,
            username: m.username,
            name: m.name ?? null,
            role: m.role,
            is_verified: m.is_verified,
            is_owner: m.is_owner,
            is_billing_contact: m.is_billing_contact,
          })),
          pendingInvitations: invitations.map((i) => ({
            id: i.id,
            email: i.email ?? null,
            invited_role: i.invited_role as string,
            code: i.code ?? null,
            expires_at: i.expires_at,
          })),
        };
      }),

      removeFamilyMember: Effect.fn("Families.removeFamilyMember")(function* (
        userId: string,
        targetUserId: string,
      ) {
        const membership = yield* visitor
          .maybe(MembershipIdRow, (k) =>
            k
              .selectFrom("app_public.family_memberships as fm")
              .select("fm.family_id")
              .where("fm.user_id", "=", userId)
              .where("fm.is_owner", "=", true),
          )
          .pipe(Effect.flatMap(Option.match({
            onNone: () => Effect.fail(new Forbidden({ message: "Only the family owner can remove members", reason: "access_denied" })),
            onSome: Effect.succeed,
          })));

        yield* visitor.exec((k) =>
          k
            .selectNoFrom((eb) =>
              eb
                .fn<unknown>("app_public.remove_from_family", [
                  eb.val(membership.family_id),
                  eb.val(targetUserId),
                ])
                .as("remove_from_family"),
            ),
        );
      }),

      inviteFamilyMember: Effect.fn("Families.inviteFamilyMember")(function* (
        userId: string,
        invitee: { readonly name: string; readonly email: string },
      ) {
        const membership = yield* visitor
          .maybe(MembershipIdRow, (k) =>
            k
              .selectFrom("app_public.family_memberships as fm")
              .select("fm.family_id")
              .where("fm.user_id", "=", userId)
              .where("fm.is_owner", "=", true),
          )
          .pipe(Effect.flatMap(Option.match({
            onNone: () => Effect.fail(new Forbidden({ message: "Only the family owner can invite members", reason: "access_denied" })),
            onSome: Effect.succeed,
          })));

        yield* visitor.exec((k) =>
          k
            .selectNoFrom((eb) =>
              eb
                .fn<unknown>("app_public.invite_to_family", [
                  eb.val(membership.family_id),
                  eb.val(invitee.name),
                  eb.val(invitee.email.trim()),
                ])
                .as("invite_to_family"),
            ),
        );
      }),

      setChildEmail: Effect.fn("Families.setChildEmail")(function* (
        sessionId: string,
        parentId: string,
        childId: string,
        email: string,
      ) {
        yield* owner.exec((k) =>
          k
            .selectNoFrom((eb) =>
              eb
                .fn<void>("app_private.set_child_email", [
                  eb.val(parentId),
                  eb.val(childId),
                  eb.val(email),
                ])
                .as("set_child_email"),
            ),
        );
        return { success: true as const };
      }),

      requestChildPasswordSet: Effect.fn("Families.requestChildPasswordSet")(function* (
        sessionId: string,
        parentId: string,
        childId: string,
      ) {
        const rows = yield* owner.all(TokenRow, (k) =>
          k
            .selectNoFrom((eb) =>
              eb
                .fn<string>("app_private.request_child_password_set", [
                  eb.val(parentId),
                  eb.val(childId),
                ])
                .as("token"),
            ),
        );

        return { token: rows[0]?.token ?? "" };
      }),

      setChildPassword: Effect.fn("Families.setChildPassword")(function* (
        sessionId: string,
        childId: string,
        token: string,
        password: string,
      ) {
        yield* owner.exec((k) =>
          k
            .selectNoFrom((eb) =>
              eb
                .fn<void>("app_private.set_child_password", [
                  eb.val(childId),
                  eb.val(token),
                  eb.val(password),
                ])
                .as("set_child_password"),
            ),
        );
        return { success: true as const };
      }),

      createFamily: Effect.fn("Families.createFamily")(function* (values: { slug: string; name: string }) {
        return yield* visitor.all(CreateFamilyRow, (k) =>
          k
            .selectFrom((eb) =>
              eb
                .fn<{
                  id: string;
                  slug: string;
                  name: string;
                  description: string | null;
                  created_at: Date;
                }>("app_public.create_family", [eb.val(values.slug), eb.val(values.name)])
                .as("f"),
            )
            .selectAll(),
        );
      }),

      listFamilies: Effect.fn("Families.listFamilies")(function* () {
        return yield* visitor.all(FamilyRow, (k) =>
          k
            .selectFrom("app_public.families")
            .select(["id", "slug", "name", "description", "created_at"])
            .orderBy("created_at", "desc"),
        );
      }),

      createQrInviteFamily: Effect.fn("Families.createQrInviteFamily")(function* (values: {
        name: string;
        slug: string;
      }) {
        const row = yield* visitor.one(QrFamilyRow, (k) =>
          k
            .insertInto("app_public.families")
            .values(values)
            .returning(["id"]),
        );
        return row;
      }),

      createQrInvite: Effect.fn("Families.createQrInvite")(function* (
        familyId: string,
        invitedRole?: string,
      ) {
        return yield* owner.one(QrInviteRow, (k) =>
          k
            .selectFrom((eb) =>
              eb
                .fn<{
                  id: string;
                  code: string;
                  expires_at: Date;
                }>("app_private.create_qr_invite", [
                  eb.val(familyId),
                  eb.val(invitedRole ?? "parent"),
                ])
                .as("i"),
            )
            .select(["id", "code", "expires_at"]),
        );
      }),

      listFamilyInvitations: Effect.fn("Families.listFamilyInvitations")(function* (familyId: string) {
        return yield* visitor.all(FamilyInvitationRow, (k) =>
          k
            .selectFrom("app_public.family_invitations as fi")
            .innerJoin("app_public.families as f", "f.id", "fi.family_id")
            .select([
              "fi.id", "f.id as family_id", "f.name as family_name", "fi.code",
              "fi.user_id", "fi.email", "fi.invited_role",
            ])
            .where("fi.family_id", "=", familyId),
        );
      }),

      /** A QR invitation, shown before the person signs up. Email invitations log in at /invite. */
      invitation: Effect.fn("Families.invitation")(function* (invitationId: string, code: string) {
        const invitation = yield* owner
          .maybe(InvitationDetailRow, (k) =>
            k
              .selectFrom("app_public.family_invitations")
              .select(["id", "family_id", "code", "invited_role", "expires_at"])
              .where("id", "=", invitationId)
              .where("user_id", "is", null)
              .where("email", "is", null),
          )
          .pipe(Effect.flatMap(Option.match({
            onNone: () => Effect.fail(new NotFound({ message: "Invitation not found" })),
            onSome: Effect.succeed,
          })));

        if (invitation.code !== code) {
          return yield* new NotFound({ message: "Invalid invitation code" });
        }

        if (invitation.expires_at && new Date(String(invitation.expires_at)) < new Date()) {
          return yield* new Denied({ message: "This invitation has expired" });
        }

        const family = yield* owner
          .maybe(FamilyDetailRow, (k) =>
            k
              .selectFrom("app_public.families")
              .select(["id", "slug", "name", "description", "created_at"])
              .where("id", "=", invitation.family_id),
          )
          .pipe(Effect.flatMap(Option.match({
            onNone: () => Effect.fail(new NotFound({ message: "Invitation family not found" })),
            onSome: Effect.succeed,
          })));

        return {
          ...family,
          invited_role: invitation.invited_role
            ? yield* S.decodeUnknownEffect(FamilyInviteRole)(invitation.invited_role).pipe(Effect.orDie)
            : undefined,
        };
      }),

      acceptInvitation: Effect.fn("Families.acceptInvitation")(function* (values: {
        invitationId: string;
        code?: string;
        username: string;
        password: string;
        name: string;
        email?: string;
      }) {
        const session = yield* owner.withTransaction(
          Effect.gen(function* () {
            const invitation = yield* owner
              .maybe(InvitationDetailRow, (k) =>
                k
                  .selectFrom("app_public.family_invitations")
                  .select(["id", "family_id", "code", "invited_role", "expires_at"])
                  .where("id", "=", values.invitationId)
                  .where("user_id", "is", null)
                  .where("email", "is", null)
                  .forUpdate(),
              )
              .pipe(Effect.flatMap(Option.match({
                onNone: () => Effect.fail(new Denied({ message: "Invitation not found" })),
                onSome: Effect.succeed,
              })));

            if (invitation.code !== (values.code ?? "")) {
              return yield* new Denied({ message: "Invalid invitation code" });
            }

            if (invitation.expires_at && new Date(String(invitation.expires_at)) < new Date()) {
              return yield* new Denied({ message: "This invitation has expired" });
            }

            const email = values.email || null;
            if (email) {
              const { sent } = yield* owner.one(LoginLinkRow, (k) =>
                k.selectNoFrom(
                  sql<boolean>`app_private.send_invitation_login_link(${email}::citext)`.as("sent"),
                ),
              );
              // Returned, not failed: a failure would roll the queued link back.
              if (sent) return null;
            }

            const created = yield* owner.one(CreatedUserRow, (k) =>
              k
                .selectFrom(
                  sql<UserRow>`app_private.really_create_user(
                    ${values.username}::citext,
                    ${values.name},
                    null,
                    false,
                    ${email},
                    ${values.password}
                  )`.as("u"),
                )
                .selectAll(),
            );

            // The same fallback as app_public.accept_invitation_to_family.
            yield* owner.exec((k) =>
              k.selectNoFrom(
                sql`app_private.admit_user(
                  ${created.id}::uuid,
                  ${invitation.invited_role ?? "student"}::app_public.user_role
                )`.as("admitted"),
              ),
            );
            const user = yield* owner.one(CreatedUserRow, (k) =>
              k
                .selectFrom("app_public.users")
                .select(["id", "username", "name", "role", "is_verified"])
                .where("id", "=", created.id),
            );

            yield* owner.exec((k) =>
              k
                .selectNoFrom(
                  sql`app_private.join_family(${invitation.family_id}::uuid, ${user.id}::uuid)`.as("joined"),
                ),
            );

            yield* owner.exec((k) =>
              k
                .deleteFrom("app_public.family_invitations")
                .where("id", "=", invitation.id),
            );

            return yield* users.sessionFromUser({ ...user, name: user.name ?? "" });
          }),
        );
        if (!session) {
          return yield* new Denied({
            message:
              "You already have an invitation for this email address. We sent it a login link: open it to sign in.",
          });
        }
        return session;
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(Users.layer));
}

// Row schemas
const LoginLinkRow = S.Struct({ sent: S.Boolean });

const ChildRow = S.Struct({
  id: S.String,
  username: S.String,
  name: S.NullOr(S.String),
  role: S.String,
  is_verified: S.Boolean,
});

const MembershipRow = S.Struct({
  id: S.String,
  slug: S.String,
  name: S.String,
  description: S.NullOr(S.String),
  is_owner: S.Boolean,
  is_billing_contact: S.Boolean,
});

const MemberRow = S.Struct({
  id: S.String,
  username: S.String,
  name: S.NullOr(S.String),
  role: AccountRole,
  is_verified: S.Boolean,
  is_owner: S.Boolean,
  is_billing_contact: S.Boolean,
});

const InvitationRow = S.Struct({
  id: S.String,
  email: S.NullOr(S.String),
  invited_role: S.NullOr(S.String),
  code: S.NullOr(S.String),
  expires_at: S.NullOr(S.Date),
});

const MembershipIdRow = S.Struct({
  family_id: S.String,
});

const CreateFamilyRow = S.Struct({
  id: S.String,
  slug: S.String,
  name: S.String,
  description: S.NullOr(S.String),
  created_at: S.Date,
});

const FamilyRow = S.Struct({
  id: S.String,
  slug: S.String,
  name: S.String,
  description: S.NullOr(S.String),
  created_at: S.Date,
});

const QrFamilyRow = S.Struct({
  id: S.String,
});

const QrInviteRow = S.Struct({
  id: S.String,
  code: S.String,
  expires_at: S.Date,
});

const FamilyInvitationRow = S.Struct({
  id: S.String,
  family_id: S.String,
  family_name: S.String,
  code: S.NullOr(S.String),
  user_id: S.NullOr(S.String),
  email: S.NullOr(S.String),
  invited_role: S.NullOr(S.String),
});

const InvitationDetailRow = S.Struct({
  id: S.String,
  family_id: S.NullOr(S.String),
  code: S.NullOr(S.String),
  invited_role: S.NullOr(S.String),
  expires_at: S.NullOr(S.Date),
});

const FamilyDetailRow = S.Struct({
  id: S.String,
  slug: S.String,
  name: S.String,
  description: S.NullOr(S.String),
  created_at: S.Date,
});

const TokenRow = S.Struct({
  token: S.String,
});

const CreatedUserRow = S.Struct({
  id: S.String,
  username: S.String,
  name: S.NullOr(S.String),
  role: AccountRole,
  is_verified: S.Boolean,
});