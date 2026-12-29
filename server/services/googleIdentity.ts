import { ArcticFetchError, Google, OAuth2RequestError } from "arctic";
import { Config, Context, Effect, Layer, Option, Redacted } from "effect";
import * as S from "effect/Schema";
import { ServiceUnavailable } from "@danielfgray/stompbox/http";
import { BadGateway, Denied } from "../../shared/api/errors.js";
import { BooleanFromString } from "../../shared/schemas.js";

/** What Google says about the person who signed in, as `link_or_register_user` reads it. */
export type GoogleUserInfo = {
  sub: string;
  email_verified: boolean;
  [claim: string]: unknown;
};

/** The two things signing in asks of Google: where to send the browser, and who came back. */
export class GoogleIdentity extends Context.Service<GoogleIdentity>()("dfg-rocks/googleIdentity", {
  make: Effect.succeed({
    authorizationUrl: (
      rootUrl: string,
      state: string,
      codeVerifier: string,
    ): Effect.Effect<URL, ServiceUnavailable> =>
      Effect.map(googleClient(rootUrl), (client) => {
        const url = client.createAuthorizationURL(state, codeVerifier, [
          "openid",
          "email",
          "profile",
        ]);
        url.searchParams.set("access_type", "offline");
        return url;
      }),
    signIn: (
      rootUrl: string,
      code: string,
      codeVerifier: string,
    ): Effect.Effect<
      { userInfo: GoogleUserInfo; tokens: unknown },
      ServiceUnavailable | BadGateway | Denied
    > =>
      Effect.gen(function* () {
        const client = yield* googleClient(rootUrl);
        const tokens = yield* Effect.tryPromise({
          try: () => client.validateAuthorizationCode(code, codeVerifier),
          catch: (error) => mapOAuthError("google", error),
        });
        const userInfo = yield* fetchUserInfo(tokens.accessToken());
        return { userInfo, tokens: tokens.data };
      }),
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

export function mapOAuthError(provider: "google" | "apple", error: unknown): Denied | BadGateway {
  const name = provider === "google" ? "Google" : "Apple";
  if (error instanceof OAuth2RequestError) {
    return new Denied({ message: `${name} OAuth request failed (${error.code})` });
  }
  if (error instanceof ArcticFetchError) {
    return new BadGateway({ message: `${name} OAuth request failed` });
  }
  return new BadGateway({ message: `${name} OAuth failed` });
}

export const emailVerifiedClaim = (claim: unknown): boolean =>
  Option.getOrElse(S.decodeUnknownOption(EmailVerifiedClaim)(claim), () => false);

const EmailVerifiedClaim = S.Union([S.Boolean, BooleanFromString]);

const googleClient = Effect.fnUntraced(
  function* (rootUrl: string) {
    return new Google(
      yield* Config.NonEmptyString("GOOGLE_CLIENT_ID"),
      Redacted.value(yield* Config.Redacted("GOOGLE_CLIENT_SECRET")),
      `${rootUrl}/api/oauth/google/callback`,
    );
  },
  Effect.mapError(
    () =>
      new ServiceUnavailable({
        message: "Google OAuth is not configured",
        reason: "misconfigured",
      }),
  ),
);

const fetchUserInfo = Effect.fnUntraced(function* (accessToken: string) {
  const response = yield* Effect.tryPromise(() =>
    fetch("https://openidconnect.googleapis.com/v1/userinfo", {
      headers: { Authorization: `Bearer ${accessToken}` },
    }),
  ).pipe(Effect.orDie);
  if (!response.ok) {
    return yield* new BadGateway({ message: "Failed to fetch Google user info" });
  }
  const userInfo = (yield* Effect.tryPromise(
    () => response.json() as Promise<Record<string, unknown>>,
  ).pipe(Effect.orDie)) as Record<string, unknown>;
  if (typeof userInfo.sub !== "string") {
    return yield* new Denied({ message: "Google user info is missing subject" });
  }
  return {
    ...userInfo,
    sub: userInfo.sub,
    email_verified: emailVerifiedClaim(userInfo.email_verified),
  };
});
