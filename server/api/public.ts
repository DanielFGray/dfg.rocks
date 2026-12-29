import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Config, Effect, Option } from "effect";
import { Contract } from "../../shared/httpApi.js";
import {
  decodeOAuthRedirect,
  decodeOAuthState,
  encodeOAuthRedirect,
  encodeOAuthState,
  getOAuthCookieName,
  getOAuthRedirectCookieName,
  getOAuthRedirectTarget,
} from "../services/oauth.js";
import { Families } from "../services/families.js";
import { Account } from "../services/account.js";
import { Contact } from "../services/contact.js";
import { OAuth, type OAuthProvider } from "../services/oauth.js";
import { Sessions } from "../services/sessions.js";
import { checkRateLimit, clientIdentifierFromHeaders } from "../rateLimit.js";
import { FEEDBACK_EVENT, stripPageUrl } from "../../shared/feedback.js";
import { Users } from "../services/users.js";
import { Stripe } from "../services/stripe.js";
import { StripeWebhook } from "../services/stripeWebhook.js";
import { emailVerifiedClaim } from "../services/googleIdentity.js";
import { GoogleCalendar } from "../services/googleCalendar.js";
import { StudioRates } from "../services/studioRates.js";
import { setSessionCookie } from "./raw.js";
import { Denied } from "../../shared/api/errors.js";

const OAUTH_EMAIL_TAKEN_MESSAGE =
  "An account already uses that email address. Sign in with your password.";

/**
 * A provider email that belongs to another account returns the browser to the login page with a
 * message, not a raw API error, and clears the OAuth cookies the callback consumed.
 */
const oauthEmailTakenRedirect = Effect.fnUntraced(function* (
  provider: OAuthProvider,
  rootUrl: string,
  redirectTarget: string | undefined,
) {
  const oauth = yield* OAuth;
  const cookieOptions = yield* oauth.getOAuthCookieOptions(provider, rootUrl);
  const query = new URLSearchParams({ error: OAUTH_EMAIL_TAKEN_MESSAGE });
  if (redirectTarget) query.set("redirect", redirectTarget);
  let response = HttpServerResponse.redirect(
    new URL(`/login?${query.toString()}`, rootUrl).toString(),
  );
  response = yield* HttpServerResponse.expireCookie(
    response,
    getOAuthCookieName(provider),
    cookieOptions,
  ).pipe(Effect.orDie);
  response = yield* HttpServerResponse.expireCookie(
    response,
    getOAuthRedirectCookieName(provider),
    cookieOptions,
  ).pipe(Effect.orDie);
  return response;
});

export const PublicApiGroupLive = HttpApiBuilder.group(Contract, "public", (handlers) =>
  handlers
    .handle(
      "subscriptionPlans",
      Effect.fnUntraced(function* () {
        const plans = yield* Stripe.use((stripe) => stripe.planPrices());
        return { plans };
      }),
    )

    .handle(
      "contact",
      Effect.fnUntraced(function* ({ request, payload }) {
        yield* checkRateLimit("contact", request.headers);
        yield* Contact.use((contactService) =>
          contactService.submitContact(
            payload,
            Option.fromNullishOr(clientIdentifierFromHeaders(request.headers)),
          ),
        );
        return { success: true as const };
      }),
    )

    .handle(
      "feedback",
      Effect.fnUntraced(function* ({ request, payload }) {
        yield* checkRateLimit("feedback", request.headers);
        if (payload.website) {
          // A refusal logs a plain record, not a feedback one: only accepted
          // submissions reach the feedback stream.
          yield* Effect.logInfo("Feedback refused: honeypot filled");
          return yield* new Denied({ message: "Invalid submission" });
        }
        // The user's id comes from the session, never from the client, so a signed-out
        // record has none and a signed-in one cannot name another user.
        const session = yield* Sessions.use((service) =>
          service.validateSessionToken(request.cookies.session),
        );
        // The client strips the URL too; the server strips again, so the tokens of
        // reset, verification, deletion and invite links never reach the log.
        const pageUrl = stripPageUrl(payload.page_url);
        // One record per accepted submission. `event: "feedback"` is the marker
        // the OpenObserve stream filters on; the other attributes carry the
        // fields, with "" for an optional one left out, the same columns in
        // every app. The message is the record's body and an attribute.
        yield* Effect.logInfo(payload.message).pipe(
          Effect.annotateLogs({
            event: FEEDBACK_EVENT,
            message: payload.message,
            category: payload.category,
            contact: payload.contact ?? "",
            page_url: pageUrl,
            app_version: payload.app_version,
            user_id: session?.user.id ?? "",
          }),
        );
        return { success: true as const };
      }),
    )

    .handle(
      "availableSlots",
      Effect.fnUntraced(function* ({ request, query }) {
        // Each call reads the teacher's calendar from Google, and anyone may make it.
        yield* checkRateLimit("available-slots", request.headers);
        return yield* GoogleCalendar.use((calendar) =>
          calendar.getAvailableSlots({
            date: query.date,
            days: query.days ?? 7,
            duration: query.duration ?? 60,
          }),
        );
      }),
    )
    .handle(
      "bookingPrices",
      Effect.fnUntraced(function* () {
        return yield* StudioRates.use((rates) => rates.publicBookingOptions());
      }),
    )

    .handleRaw(
      "oauthGoogle",
      Effect.fnUntraced(function* ({ request }) {
        const webRequest = request.source as Request;
        const rootUrl = yield* Config.String("VITE_ROOT_URL").pipe(Effect.orDie);
        const oauth = yield* OAuth;
        const authorization = yield* oauth.createAuthorizationRequest(
          "google",
          rootUrl,
          new URL(webRequest.url).searchParams.get("redirect") ?? undefined,
        );
        const oauthCookieName = getOAuthCookieName("google");
        const redirectCookieName = getOAuthRedirectCookieName("google");
        const cookieOptions = yield* oauth.getOAuthCookieOptions("google", rootUrl);
        let response = HttpServerResponse.redirect(authorization.url.toString());
        response = yield* HttpServerResponse.setCookie(
          response,
          oauthCookieName,
          encodeOAuthState(authorization.state),
          cookieOptions,
        ).pipe(Effect.orDie);
        response = authorization.state.redirect
          ? yield* HttpServerResponse.setCookie(
              response,
              redirectCookieName,
              encodeOAuthRedirect(authorization.state.redirect),
              cookieOptions,
            ).pipe(Effect.orDie)
          : yield* HttpServerResponse.expireCookie(
              response,
              redirectCookieName,
              cookieOptions,
            ).pipe(Effect.orDie);
        return response;
      }),
    )

    .handleRaw(
      "oauthGoogleCallback",
      Effect.fnUntraced(function* ({ request }) {
        const webRequest = request.source as Request;
        const rootUrl = yield* Config.String("VITE_ROOT_URL").pipe(Effect.orDie);
        const query = new URL(webRequest.url).searchParams;
        const cookieName = getOAuthCookieName("google");
        const redirectCookieName = getOAuthRedirectCookieName("google");
        const oauthState = decodeOAuthState(request.cookies[cookieName]);
        const redirectTarget =
          oauthState?.redirect ?? decodeOAuthRedirect(request.cookies[redirectCookieName]);
        const error = query.get("error") ?? undefined;
        const code = query.get("code") ?? undefined;
        const state = query.get("state") ?? undefined;
        if (error) {
          return yield* new Denied({
            message: `Google OAuth failed (${error})`,
          });
        }
        if (!code || !state) {
          return yield* new Denied({
            message: "Missing Google OAuth callback parameters",
          });
        }
        if (!oauthState?.codeVerifier || oauthState.state !== state) {
          return yield* new Denied({
            message: "Invalid or expired Google OAuth state",
          });
        }
        const codeVerifier = oauthState.codeVerifier;
        const oauth = yield* OAuth;
        const { userInfo, tokens } = yield* oauth.signInWithGoogle(rootUrl, code, codeVerifier);
        const user = yield* OAuth.use((oauthService) =>
          oauthService.linkOrRegisterOAuthUser({
            service: "google",
            identifier: userInfo.sub,
            profile: userInfo,
            tokens,
          }),
        ).pipe(Effect.catchTag("OAuthEmailTaken", () => Effect.succeed(null)));
        if (user === null) {
          return yield* oauthEmailTakenRedirect("google", rootUrl, redirectTarget);
        }
        const session = yield* Users.use((userService) =>
          userService.sessionFromUser({ ...user, name: user.name ?? "" }),
        );
        let response = HttpServerResponse.redirect(
          new URL(getOAuthRedirectTarget(redirectTarget), rootUrl).toString(),
        );
        response = yield* HttpServerResponse.expireCookie(
          response,
          cookieName,
          yield* oauth.getOAuthCookieOptions("google", rootUrl),
        ).pipe(Effect.orDie);
        response = yield* HttpServerResponse.expireCookie(
          response,
          redirectCookieName,
          yield* oauth.getOAuthCookieOptions("google", rootUrl),
        ).pipe(Effect.orDie);
        response = yield* setSessionCookie(response, session.token, session.expiresAt);
        return response;
      }),
    )

    .handleRaw(
      "stripeWebhook",
      Effect.fnUntraced(function* ({ request }) {
        // The signature covers these bytes, so they are read unchanged, not as decoded text.
        const body = yield* request.arrayBuffer.pipe(
          Effect.mapError(
            () =>
              new Denied({
                message: "Stripe request body could not be read",
              }),
          ),
        );
        const webhook = yield* StripeWebhook;
        yield* webhook.receive(new Uint8Array(body), request.headers["stripe-signature"]);
        return HttpServerResponse.jsonUnsafe({ received: true });
      }),
    )

    .handleRaw(
      "oauthApple",
      Effect.fnUntraced(function* ({ request }) {
        const webRequest = request.source as Request;
        const rootUrl = yield* Config.String("VITE_ROOT_URL").pipe(Effect.orDie);
        const oauth = yield* OAuth;
        const authorization = yield* oauth.createAuthorizationRequest(
          "apple",
          rootUrl,
          new URL(webRequest.url).searchParams.get("redirect") ?? undefined,
        );
        const oauthCookieName = getOAuthCookieName("apple");
        const redirectCookieName = getOAuthRedirectCookieName("apple");
        const cookieOptions = yield* oauth.getOAuthCookieOptions("apple", rootUrl);
        let response = yield* HttpServerResponse.setCookie(
          HttpServerResponse.redirect(authorization.url.toString()),
          oauthCookieName,
          encodeOAuthState(authorization.state),
          cookieOptions,
        ).pipe(Effect.orDie);
        response = authorization.state.redirect
          ? yield* HttpServerResponse.setCookie(
              response,
              redirectCookieName,
              encodeOAuthRedirect(authorization.state.redirect),
              cookieOptions,
            ).pipe(Effect.orDie)
          : yield* HttpServerResponse.expireCookie(
              response,
              redirectCookieName,
              cookieOptions,
            ).pipe(Effect.orDie);
        return response;
      }),
    )

    .handle(
      "oauthAppleCallback",
      Effect.fnUntraced(function* ({ request, payload }) {
        const rootUrl = yield* Config.String("VITE_ROOT_URL").pipe(Effect.orDie);
        const cookieName = getOAuthCookieName("apple");
        const redirectCookieName = getOAuthRedirectCookieName("apple");
        const oauthState = decodeOAuthState(request.cookies[cookieName]);
        const redirectTarget =
          oauthState?.redirect ?? decodeOAuthRedirect(request.cookies[redirectCookieName]);
        const { error, code, state, user } = payload;
        if (error) {
          return yield* new Denied({
            message: `Apple OAuth failed (${error})`,
          });
        }
        if (!code || !state) {
          return yield* new Denied({
            message: "Missing Apple OAuth callback parameters",
          });
        }
        if (!oauthState || oauthState.state !== state) {
          return yield* new Denied({
            message: "Invalid or expired Apple OAuth state",
          });
        }
        const oauth = yield* OAuth;
        const tokens = yield* oauth.exchangeAppleCode(rootUrl, code);
        const claims = yield* oauth.verifyAppleIdToken(tokens.idToken());
        const sub = typeof claims.sub === "string" ? claims.sub : undefined;
        if (!sub) {
          return yield* new Denied({ message: "Invalid Apple id_token" });
        }
        const firstName = user?.name?.firstName;
        const lastName = user?.name?.lastName;
        // The id token's email is the provider-verified one. The form-post `user.email`
        // is not signed by Apple, so it never counts as verified.
        const claimEmail = typeof claims.email === "string" ? claims.email : undefined;
        const profile = {
          sub,
          email: claimEmail ?? user?.email,
          email_verified: claimEmail !== undefined && emailVerifiedClaim(claims.email_verified),
          name: [firstName, lastName].filter(Boolean).join(" ").trim() || undefined,
        };
        const linkedUser = yield* OAuth.use((oauthService) =>
          oauthService.linkOrRegisterOAuthUser({
            service: "apple",
            identifier: sub,
            profile,
            tokens: tokens.data,
          }),
        ).pipe(Effect.catchTag("OAuthEmailTaken", () => Effect.succeed(null)));
        if (linkedUser === null) {
          return yield* oauthEmailTakenRedirect("apple", rootUrl, redirectTarget);
        }
        const session = yield* Users.use((userService) =>
          userService.sessionFromUser({
            ...linkedUser,
            name: linkedUser.name ?? "",
          }),
        );
        let response = HttpServerResponse.redirect(
          new URL(getOAuthRedirectTarget(redirectTarget), rootUrl).toString(),
        );
        response = yield* HttpServerResponse.expireCookie(
          response,
          cookieName,
          yield* oauth.getOAuthCookieOptions("apple", rootUrl),
        ).pipe(Effect.orDie);
        response = yield* HttpServerResponse.expireCookie(
          response,
          redirectCookieName,
          yield* oauth.getOAuthCookieOptions("apple", rootUrl),
        ).pipe(Effect.orDie);
        response = yield* setSessionCookie(response, session.token, session.expiresAt);
        return response;
      }),
    )

    .handle(
      "verifyEmail",
      Effect.fnUntraced(function* ({ request, payload }) {
        yield* checkRateLimit("verify-email", request.headers);
        yield* Account.use((accountService) => accountService.verifyEmail(payload.token));
        return { success: true as const };
      }),
    )

    .handle(
      "invitation",
      Effect.fnUntraced(function* ({ params, query }) {
        return yield* Families.use((familyService) =>
          familyService.invitation(params.id, query.code ?? ""),
        );
      }),
    )

    .handle(
      "acceptInvitation",
      Effect.fnUntraced(function* ({ request, params, payload }) {
        yield* checkRateLimit("accept-invite", request.headers);
        const session = yield* Families.use((familyService) =>
          familyService.acceptInvitation({
            invitationId: params.id,
            code: payload.code,
            username: payload.username,
            password: payload.password,
            name: payload.name,
            email: payload.email,
          }),
        );
        let response = HttpServerResponse.jsonUnsafe(session.response);
        response = yield* setSessionCookie(response, session.token, session.expiresAt);
        return response;
      }),
    ),
);
