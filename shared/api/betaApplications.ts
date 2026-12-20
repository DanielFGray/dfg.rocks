import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { Schema as S } from "effect";
import { Admin, Csrf, Session } from "./guards.js";
import { SuccessResponse } from "../schemas.js";
import { params } from "./fields.js";

/**
 * The beta application form on /for-teachers. `teacher_count` is 1 for a solo teacher and more for
 * a studio. `website` is a field people never see; a bot that fills it is refused.
 */
export const BetaApplicationPayload = S.Struct({
  name: S.String.pipe(S.check(S.isNonEmpty())),
  email: S.String.pipe(S.check(S.isNonEmpty())),
  instruments: S.String.pipe(S.check(S.isNonEmpty()), S.check(S.isMaxLength(500))),
  student_count: S.Int.pipe(S.check(S.isGreaterThanOrEqualTo(0))),
  current_tools: S.optional(S.String.pipe(S.check(S.isMaxLength(2000)))),
  teacher_count: S.Int.pipe(S.check(S.isGreaterThanOrEqualTo(1))),
  website: S.optional(S.String),
});

/** How many beta spots staff have accepted. The page compares it with its own spot count. */
export const BetaStatus = S.Struct({ accepted: S.Finite });

export const BetaApplication = S.Struct({
  id: S.String,
  name: S.String,
  email: S.String,
  instruments: S.String,
  student_count: S.Finite,
  current_tools: S.String,
  teacher_count: S.Finite,
  accepted: S.Boolean,
  created_at: S.DateFromString,
});

const AcceptPayload = S.Struct({ accepted: S.Boolean });

export const betaApplicationsGroup = HttpApiGroup.make("betaApplications")
  .add(
    HttpApiEndpoint.post("submit", "/beta-applications", {
      payload: BetaApplicationPayload,
      success: SuccessResponse,
    }).middleware(Csrf),
  )
  .add(HttpApiEndpoint.get("status", "/beta-applications/status", { success: BetaStatus }))
  .prefix("/api");

export const betaApplicationsAdminGroup = HttpApiGroup.make("betaApplicationsAdmin")
  .add(
    HttpApiEndpoint.get("list", "/beta-applications", {
      success: S.Array(BetaApplication),
    }),
  )
  .add(
    HttpApiEndpoint.patch("setAccepted", "/beta-applications/:id", {
      params: params("id"),
      payload: AcceptPayload,
      success: SuccessResponse,
    }),
  )
  .middleware(Csrf)
  .middleware(Admin)
  .middleware(Session)
  .prefix("/api/admin");
