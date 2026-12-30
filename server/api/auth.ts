import { signedOutMe } from "../../shared/api/auth.js";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Effect, Option } from "effect";
import { withAuthContext } from "../visitor.js";
import { Contract } from "../../shared/httpApi.js";
import { checkRateLimit } from "../rateLimit.js";
import { serializeUser } from "../../shared/responseMappers.js";
import { Auth } from "../services/auth.js";
import { Sessions } from "../services/sessions.js";
import { Users } from "../services/users.js";
import { expireSessionCookie, setSessionCookie } from "./raw.js";

function cookieIdFromToken(token: string): string | undefined {
  return token.split(".")[0] || undefined;
}

export const AuthApiGroupLive = HttpApiBuilder.group(Contract, "auth", (handlers) =>
  handlers
    .handle(
      "login",
      Effect.fnUntraced(function* ({ request, payload }) {
        yield* checkRateLimit("login", request.headers);
        const result = yield* Auth.use((authService) => authService.login(payload));
        const primaryEmail = yield* Users.use((userService) =>
          userService.primaryEmailForUser(result.user.user_id),
        );
        let response = HttpServerResponse.jsonUnsafe(
          serializeUser({
            id: result.user.user_id,
            username: result.user.username,
            name: result.user.name,
            email: Option.getOrNull(primaryEmail)?.email ?? null,
            role: result.user.role,
            is_verified: result.user.is_verified ?? false,
          }),
        );
        response = yield* setSessionCookie(response, result.token, result.expiresAt);
        return response;
      }),
    )
    .handle(
      "magicLink",
      Effect.fnUntraced(function* ({ request, payload }) {
        yield* checkRateLimit("magic-link", request.headers);
        yield* Auth.use((authService) => authService.generateMagicLink(payload.email));
        return { success: true as const };
      }),
    )
    .handle(
      "verifyMagicLink",
      Effect.fnUntraced(function* ({ request, payload }) {
        yield* checkRateLimit("verify-magic-link", request.headers);
        const session = yield* Auth.use((authService) =>
          authService.consumeMagicLink(payload.token),
        );
        let response = HttpServerResponse.jsonUnsafe(session.response);
        response = yield* setSessionCookie(response, session.token, session.expiresAt);
        return response;
      }),
    )
    .handle(
      "logout",
      Effect.fnUntraced(function* ({ request }) {
        const token = request.cookies.session;
        const cookieId = token ? cookieIdFromToken(token) : undefined;
        yield* Auth.use((authService) => authService.logout(cookieId));
        return yield* expireSessionCookie(
          HttpServerResponse.jsonUnsafe({ success: true as const }),
        );
      }),
    )
    .handle(
      "forgotPassword",
      Effect.fnUntraced(function* ({ request, payload }) {
        yield* checkRateLimit("forgot-password", request.headers);
        yield* Auth.use((authService) => authService.forgotPassword(payload));
        return { success: true as const };
      }),
    )
    .handle(
      "resetPassword",
      Effect.fnUntraced(function* ({ request, payload }) {
        yield* checkRateLimit("reset-password", request.headers);
        const result = yield* Auth.use((authService) => authService.resetPassword(payload));
        let response = HttpServerResponse.jsonUnsafe({
          success: true as const,
        });
        response = yield* setSessionCookie(response, result.token, result.expiresAt);
        return response;
      }),
    )
    .handle(
      "me",
      Effect.fnUntraced(function* ({ request }) {
        const session = yield* Sessions.use((service) =>
          service.validateSessionToken(request.cookies.session),
        );
        if (!session) {
          return signedOutMe;
        }
        return yield* Auth.use((service) =>
          service.me(session.session.id, session.user.id, session.session.active_student_id),
        ).pipe(withAuthContext(session.session.id));
      }),
    )
    .handle(
      "resendVerification",
      Effect.fnUntraced(function* ({ request }) {
        yield* checkRateLimit("resend-verification", request.headers);
        const session = yield* Sessions.use((sessionService) =>
          sessionService.validateSessionToken(request.cookies.session),
        );
        if (!session) {
          return { success: true as const };
        }
        yield* Auth.use((authService) =>
          authService.resendVerification(session.user.id).pipe(withAuthContext(session.session.id)),
        );
        return { success: true as const };
      }),
    ),
);
