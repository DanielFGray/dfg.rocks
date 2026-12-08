import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { Csrf } from "./guards.js";
import { Schema as S } from "effect";
import { User, SuccessResponse } from "../schemas.js";

const LoginPayload = S.Struct({
  id: S.String,
  password: S.String,
});

const MagicLinkPayload = S.Struct({ email: S.String });

const VerifyMagicLinkPayload = S.Struct({ token: S.String });

const ResetPasswordPayload = S.Struct({
  token: S.String,
  password: S.String,
});

export const MeResponse = S.Struct({
  user: S.NullOr(User),
  /** The signed-in student or parent has not finished onboarding (app/routes/_authed/onboarding.tsx). */
  needsOnboarding: S.Boolean,
  isParent: S.Boolean,
  /** The user pays for their own lessons or for a family (app_public.payer_relation), so has a "My bills" page. */
  isPayer: S.Boolean,
  familyStudents: S.Array(User),
  activeStudentId: S.NullishOr(S.String),
  activeStudent: S.NullishOr(
    S.Struct({
      id: S.String,
      username: S.String,
      name: S.String,
    }),
  ),
});

export type MeResponse = S.Schema.Type<typeof MeResponse>;

/** What `me` answers when no session is signed in. */
export const signedOutMe: MeResponse = {
  user: null,
  needsOnboarding: false,
  isParent: false,
  isPayer: false,
  familyStudents: [],
  activeStudentId: null,
  activeStudent: null,
};

export const authGroup = HttpApiGroup.make("auth")
  .add(
    HttpApiEndpoint.post("login", "/login", {
      payload: LoginPayload,
      success: User,
    }).middleware(Csrf),
  )
  .add(
    HttpApiEndpoint.post("magicLink", "/magic-link", {
      payload: MagicLinkPayload,
      success: SuccessResponse,
    }).middleware(Csrf),
  )
  .add(
    HttpApiEndpoint.post("verifyMagicLink", "/magic-link/verify", {
      payload: VerifyMagicLinkPayload,
      success: User,
    }).middleware(Csrf),
  )
  .add(
    HttpApiEndpoint.post("logout", "/logout", {
      success: SuccessResponse,
    }).middleware(Csrf),
  )
  .add(
    HttpApiEndpoint.post("forgotPassword", "/forgot-password", {
      payload: MagicLinkPayload,
      success: SuccessResponse,
    }).middleware(Csrf),
  )
  .add(
    HttpApiEndpoint.post("resetPassword", "/reset-password", {
      payload: ResetPasswordPayload,
      success: SuccessResponse,
    }).middleware(Csrf),
  )
  .add(HttpApiEndpoint.get("me", "/me", { success: MeResponse }))
  .add(
    HttpApiEndpoint.post("resendVerification", "/resend-verification", {
      success: SuccessResponse,
    }).middleware(Csrf),
  )
  .prefix("/api");
