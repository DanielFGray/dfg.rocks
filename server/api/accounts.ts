import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Effect } from "effect";
import { withAuthContext } from "../visitor.js";
import { checkRateLimit } from "../rateLimit.js";
import { Contract } from "../../shared/httpApi.js";
import { CurrentSession } from "../../shared/api/guards.js";
import { Account } from "../services/account.js";
import { Sessions } from "../services/sessions.js";
import { StudentProfiles } from "../services/studentProfiles.js";
import { expireSessionCookie } from "./raw.js";
import { Forbidden } from "@danielfgray/stompbox/http";
import { Denied } from "../../shared/api/errors.js";

export const AccountsApiGroupLive = HttpApiBuilder.group(Contract, "accounts", (handlers) =>
  handlers
    .handle(
      "requestDeleteAccount",
      Effect.fnUntraced(function* () {
        const auth = yield* CurrentSession;
        yield* Account.use((accountService) =>
          accountService.requestDeleteAccount().pipe(withAuthContext(auth.session.id)),
        );
        return { success: true as const };
      }),
    )
    .handle(
      "confirmDeleteAccount",
      Effect.fnUntraced(function* ({ payload }) {
        const auth = yield* CurrentSession;
        const deleted = yield* Account.use((accountService) =>
          accountService.confirmDeleteAccount(payload.token).pipe(withAuthContext(auth.session.id)),
        );
        if (!deleted) {
          return yield* new Denied({ message: "Invalid or expired deletion token" });
        }
        yield* Sessions.use((sessionService) => sessionService.deleteAllUserSessions(auth.user.id));
        return yield* expireSessionCookie(
          HttpServerResponse.jsonUnsafe({ success: true as const }),
        );
      }),
    )
    .handle(
      "myEmails",
      Effect.fnUntraced(function* () {
        const auth = yield* CurrentSession;
        const rows = yield* Account.use((accountService) =>
          accountService.myEmails().pipe(withAuthContext(auth.session.id)),
        );
        return rows;
      }),
    )
    .handle(
      "addMyEmail",
      Effect.fnUntraced(function* ({ payload }) {
        const auth = yield* CurrentSession;
        const row = yield* Account.use((accountService) =>
          accountService.addMyEmail(payload.email).pipe(withAuthContext(auth.session.id)),
        );
        return row;
      }),
    )
    .handle(
      "deleteMyEmail",
      Effect.fnUntraced(function* ({ params }) {
        const auth = yield* CurrentSession;
        yield* Account.use((accountService) =>
          accountService.deleteMyEmail(params.id).pipe(withAuthContext(auth.session.id)),
        );
        return { success: true as const };
      }),
    )
    .handle(
      "makePrimaryEmail",
      Effect.fnUntraced(function* ({ params }) {
        const auth = yield* CurrentSession;
        const row = yield* Account.use((accountService) =>
          accountService.makePrimaryEmail(params.id).pipe(withAuthContext(auth.session.id)),
        );
        return row;
      }),
    )
    .handle(
      "resendEmailVerification",
      Effect.fnUntraced(function* ({ request, params }) {
        yield* checkRateLimit("resend-verification", request.headers);
        const auth = yield* CurrentSession;
        yield* Account.use((accountService) =>
          accountService.resendEmailVerification(params.id).pipe(withAuthContext(auth.session.id)),
        );
        return { success: true as const };
      }),
    )
    .handle(
      "saveMyProfile",
      Effect.fnUntraced(function* ({ payload }) {
        const auth = yield* CurrentSession;
        yield* StudentProfiles.use((profiles) =>
          profiles.save(auth.user.id, payload).pipe(withAuthContext(auth.session.id)),
        );
        return { success: true as const };
      }),
    )
    .handle(
      "switchActiveStudent",
      Effect.fnUntraced(function* ({ payload }) {
        const auth = yield* CurrentSession;
        if (auth.user.role !== "parent") {
          return yield* new Forbidden({
            message: "Only parents can switch active student",
            reason: "access_denied",
          });
        }
        yield* Account.use((accountService) =>
          accountService
            .switchActiveStudent(auth.session.id, auth.user.id, payload.student_id)
            .pipe(withAuthContext(auth.session.id)),
        );
        return { success: true as const };
      }),
    ),
);
