import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { Admin, Csrf, Session, Staff } from "./guards.js";
import { Schema as S } from "effect";
import { AccountRole, FamilyInviteRole, PersonDetail, PersonSummary, SuccessResponse, UserRole } from "../schemas.js";
import { params } from "./fields.js";

export const SetUserRolePayload = S.Struct({
  role: UserRole,
});

export const SetUserRoleResponse = S.Struct({
  id: S.String,
  role: AccountRole,
});

/** Admitting gives a free member (null role) its first role: a student or a parent. */
export const AdmitPersonPayload = S.Struct({
  role: FamilyInviteRole,
});

/** Puts an existing account into a family at once, through the join step staff-created accounts take. */
export const AddFamilyMemberPayload = S.Struct({
  family_id: S.String,
});

/** Every account, for staff. Search and the role filter run on the list the client holds. */
export const peopleStaffGroup = HttpApiGroup.make("peopleStaff")
  .add(
    HttpApiEndpoint.get("people", "/people", {
      success: S.Array(PersonSummary),
    }),
  )
  .add(
    HttpApiEndpoint.get("person", "/people/:id", {
      params: params("id"),
      success: PersonDetail,
    }),
  )
  .middleware(Staff)
  .middleware(Session)
  .prefix("/api/admin");

export const peopleAdminGroup = HttpApiGroup.make("peopleAdmin")
  .add(
    HttpApiEndpoint.patch("setUserRole", "/people/:id/role", {
      params: params("id"),
      payload: SetUserRolePayload,
      success: SetUserRoleResponse,
    }),
  )
  .add(
    HttpApiEndpoint.patch("admitPerson", "/people/:id/admit", {
      params: params("id"),
      payload: AdmitPersonPayload,
      success: SetUserRoleResponse,
    }),
  )
  .add(
    HttpApiEndpoint.patch("addFamilyMember", "/people/:id/family", {
      params: params("id"),
      payload: AddFamilyMemberPayload,
      success: SuccessResponse,
    }),
  )
  .middleware(Csrf)
  .middleware(Admin)
  .middleware(Session)
  .prefix("/api/admin");
