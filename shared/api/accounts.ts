import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { Csrf, Session } from "./guards.js";
import { Schema as S } from "effect";
import { UserEmail, SuccessResponse } from "../schemas.js";
import { params } from "./fields.js";
import { StudentProfile } from "../studentProfile.js";

const ConfirmDeleteAccountPayload = S.Struct({
  token: S.String,
});

const AddEmailPayload = S.Struct({
  email: S.String,
});

const SwitchActiveStudentPayload = S.Struct({
  student_id: S.String,
});

export const accountsGroup = HttpApiGroup.make("accounts")
  .add(
    HttpApiEndpoint.post("requestDeleteAccount", "/request-delete-account", {
      success: SuccessResponse,
    }).middleware(Csrf),
  )
  .add(
    HttpApiEndpoint.post("confirmDeleteAccount", "/confirm-delete-account", {
      payload: ConfirmDeleteAccountPayload,
      success: SuccessResponse,
    }).middleware(Csrf),
  )
  .add(
    HttpApiEndpoint.get("myEmails", "/me/emails", {
      success: S.Array(UserEmail),
    }),
  )
  .add(
    HttpApiEndpoint.post("addMyEmail", "/me/emails", {
      payload: AddEmailPayload,
      success: UserEmail,
    }),
  )
  .add(
    HttpApiEndpoint.delete("deleteMyEmail", "/me/emails/:id", {
      params: params("id"),
      success: SuccessResponse,
    }),
  )
  .add(
    HttpApiEndpoint.post("makePrimaryEmail", "/me/emails/:id/make-primary", {
      params: params("id"),
      success: UserEmail,
    }),
  )
  .add(
    HttpApiEndpoint.post("resendEmailVerification", "/me/emails/:id/resend-verification", {
      params: params("id"),
      success: SuccessResponse,
    }),
  )
  .add(
    HttpApiEndpoint.put("saveMyProfile", "/me/profile", {
      payload: StudentProfile,
      success: SuccessResponse,
    }).middleware(Csrf),
  )
  .add(
    HttpApiEndpoint.post("switchActiveStudent", "/switch-active-student", {
      payload: SwitchActiveStudentPayload,
      success: SuccessResponse,
    }),
  )
  .middleware(Session)
  .prefix("/api");
