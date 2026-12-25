import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { Admin, Csrf, Session, Staff } from "./guards.js";
import { Schema as S } from "effect";
import { AccountRole, PersonDetail, PersonSummary, UserRole } from "../schemas.js";
import { params } from "./fields.js";

export const SetUserRolePayload = S.Struct({
  role: UserRole,
});

export const SetUserRoleResponse = S.Struct({
  id: S.String,
  role: AccountRole,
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
  .middleware(Csrf)
  .middleware(Admin)
  .middleware(Session)
  .prefix("/api/admin");
