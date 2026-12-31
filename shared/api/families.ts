import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { Admin, Csrf, Session } from "./guards.js";
import { Schema as S } from "effect";
import {
  CreateChildPayload,
  CreateChildResponse,
  Family,
  FamilyInviteRole,
  FamilyInvitation,
  SuccessResponse,
  AccountRole,
} from "../schemas.js";
import { params } from "./fields.js";

export const QrInviteResponse = S.Struct({
  invitationId: S.String,
  code: S.String,
  url: S.String,
  expiresAt: S.String,
});

const QrInvitePayload = S.Struct({
  name: S.optional(S.String),
  slug: S.optional(S.String),
  invited_role: FamilyInviteRole,
});

export const CreateFamilyPayload = S.Struct({
  slug: S.String,
  name: S.String,
});

export const FamilyMember = S.Struct({
  id: S.String,
  username: S.String,
  name: S.NullishOr(S.String),
  role: AccountRole,
  is_verified: S.Boolean,
  is_owner: S.Boolean,
  is_billing_contact: S.Boolean,
});

export const FamilyInfo = S.Struct({
  id: S.String,
  slug: S.String,
  name: S.String,
  description: S.NullishOr(S.String),
  members: S.Array(FamilyMember),
  pendingInvitations: S.Array(
    S.Struct({
      id: S.String,
      email: S.NullishOr(S.String),
      invited_role: S.String,
      code: S.NullishOr(S.String),
      expires_at: S.NullishOr(S.DateFromString),
    }),
  ),
});

const RemoveMemberPayload = S.Struct({
  user_id: S.String,
});

const InviteFamilyMemberPayload = S.Struct({
  /** Names the account, when the address has none yet. */
  name: S.String.pipe(S.check(S.isNonEmpty())),
  email: S.String.pipe(S.check(S.isNonEmpty())),
});

const SetChildEmailPayload = S.Struct({
  email: S.String,
});

const SetChildPasswordPayload = S.Struct({
  token: S.String,
  password: S.String,
});

const ChildPasswordResetTokenResponse = S.Struct({
  token: S.String,
});

export const familiesGroup = HttpApiGroup.make("families")
  .add(
    HttpApiEndpoint.post("createChild", "/create-child", {
      payload: CreateChildPayload,
      success: CreateChildResponse,
    }).middleware(Csrf),
  )
  .add(
    HttpApiEndpoint.get("family", "/family", {
      success: FamilyInfo,
    }),
  )
  .add(
    HttpApiEndpoint.post("removeFamilyMember", "/family/remove-member", {
      payload: RemoveMemberPayload,
      success: SuccessResponse,
    }).middleware(Csrf),
  )
  .add(
    HttpApiEndpoint.post("inviteFamilyMember", "/family/invite", {
      payload: InviteFamilyMemberPayload,
      success: SuccessResponse,
    }).middleware(Csrf),
  )
  .add(
    HttpApiEndpoint.post("setChildEmail", "/family/child/:childId/email", {
      params: params("childId"),
      payload: SetChildEmailPayload,
      success: SuccessResponse,
    }).middleware(Csrf),
  )
  .add(
    HttpApiEndpoint.post("requestChildPasswordSet", "/family/child/:childId/request-password-set", {
      params: params("childId"),
      success: ChildPasswordResetTokenResponse,
    }).middleware(Csrf),
  )
  .add(
    HttpApiEndpoint.post("setChildPassword", "/family/child/:childId/set-password", {
      params: params("childId"),
      payload: SetChildPasswordPayload,
      success: SuccessResponse,
    }).middleware(Csrf),
  )
  .middleware(Session)
  .prefix("/api");

export const familiesAdminGroup = HttpApiGroup.make("familiesAdmin")
  .add(
    HttpApiEndpoint.get("families", "/families", {
      success: S.Array(Family),
    }),
  )
  .add(
    HttpApiEndpoint.post("createFamily", "/families", {
      payload: CreateFamilyPayload,
      success: Family,
    }),
  )
  .add(
    HttpApiEndpoint.post("qrInvite", "/families/:familyId/qr-invite", {
      params: params("familyId"),
      payload: QrInvitePayload,
      success: QrInviteResponse,
    }),
  )
  .add(
    HttpApiEndpoint.get("familyInvitations", "/families/:familyId/invitations", {
      params: params("familyId"),
      success: S.Array(FamilyInvitation),
    }),
  )
  .middleware(Csrf)
  .middleware(Admin)
  .middleware(Session)
  .prefix("/api/admin");
