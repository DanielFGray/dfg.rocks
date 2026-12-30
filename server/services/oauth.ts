import { Apple, generateCodeVerifier, generateState } from "arctic";
import { Config, Context, Option, Duration, Effect, Layer, Redacted } from "effect";
import * as S from "effect/Schema";
import { sql } from "kysely";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { UserRow } from "./users.js";
import { OwnerPool } from "../pools.js";
import { onSqlState, runnerOn } from "@danielfgray/stompbox/db";
import { AccountRole } from "../../shared/schemas.js";
import { GoogleIdentity, mapOAuthError } from "./googleIdentity.js";
import { ServiceUnavailable } from "@danielfgray/stompbox/http";
import { Denied } from "../../shared/api/errors.js";
import type { DB } from "../../generated/db.js";

const OAuthUserRow = S.Struct({
  id: S.String,
  username: S.String,
  name: S.NullOr(S.String),
  role: AccountRole,
  is_verified: S.Boolean,
});

/** The provider's unverified email matches an address that already has an account. */
export class OAuthEmailTaken extends S.TaggedError<
  OAuthEmailTaken,
  { readonly brand: unique symbol }
>()("OAuthEmailTaken", {}) {}

/** Accounts that sign in through an OAuth provider. */
export class OAuth extends Context.Service<OAuth>()("dfg-rocks/oauth", {
  make: Effect.gen(function* () {
    // The pool is bound here, so the OAuth methods stay free of OwnerPool in
    // their context: the public handlers call them where no pool is provided.
    const owner = runnerOn<DB, never>(Effect.succeed(yield* OwnerPool));
    const google = yield* GoogleIdentity;
    return {
      createAuthorizationRequest: Effect.fn("OAuth.createAuthorizationRequest")(function* (
        provider: OAuthProvider,
        rootUrl: string,
        redirect?: string,
      ) {
        const normalizedRedirect = normalizeRedirect(redirect);
        const state = generateState();
        if (provider === "google") {
          const codeVerifier = generateCodeVerifier();
          const url = yield* google.authorizationUrl(rootUrl, state, codeVerifier);
          return {
            state: {
              state,
              redirect: normalizedRedirect,
              codeVerifier,
            } satisfies OAuthRequestState,
            url,
          };
        }
        const url = (yield* getAppleClientEffect(rootUrl)).createAuthorizationURL(
          state,
          appleScopes,
        );
        url.searchParams.set("response_mode", "form_post");
        return {
          state: {
            state,
            redirect: normalizedRedirect,
          } satisfies OAuthRequestState,
          url,
        };
      }),

      getOAuthCookieOptions: Effect.fn("OAuth.getOAuthCookieOptions")(function* (
        provider: OAuthProvider,
        rootUrl: string,
      ) {
        const isProduction = (yield* Config.String("NODE_ENV").pipe(Effect.orDie)) === "production";
        const rootOrigin = getRootOrigin(rootUrl);
        const isLocalhost =
          rootOrigin.hostname === "localhost" || rootOrigin.hostname === "127.0.0.1";
        const secureCookies = isProduction || rootOrigin.protocol === "https:" || isLocalhost;
        const standardSecureCookies = isProduction || rootOrigin.protocol === "https:";
        return {
          httpOnly: true,
          sameSite: provider === "apple" ? ("none" as const) : ("lax" as const),
          secure: provider === "apple" ? secureCookies : standardSecureCookies,
          path: "/api/oauth",
          maxAge: Duration.minutes(10),
        };
      }),

      /** Who the callback's code belongs to, with the provider's tokens. */
      signInWithGoogle: Effect.fn("OAuth.signInWithGoogle")(function* (
        rootUrl: string,
        code: string,
        codeVerifier: string,
      ) {
        return yield* google.signIn(rootUrl, code, codeVerifier);
      }),

      exchangeAppleCode: Effect.fn("OAuth.exchangeAppleCode")(function* (
        rootUrl: string,
        code: string,
      ) {
        const client = yield* getAppleClientEffect(rootUrl);
        return yield* Effect.tryPromise({
          try: () => client.validateAuthorizationCode(code),
          catch: (error) => mapOAuthError("apple", error),
        });
      }),

      verifyAppleIdToken: Effect.fn("OAuth.verifyAppleIdToken")(function* (idToken: string) {
        const appleConfig = yield* appleConfigEffect;
        return yield* Effect.tryPromise({
          try: () =>
            jwtVerify(idToken, appleJwks, {
              issuer: appleIssuer,
              audience: appleConfig.clientId,
            }).then((verified) => verified.payload),
          catch: () => new Denied({ message: "Invalid Apple id_token" }),
        });
      }),

      linkOrRegisterOAuthUser: Effect.fn("OAuth.linkOrRegisterOAuthUser")(function* (values: {
        service: "google" | "apple";
        identifier: string;
        profile: unknown;
        tokens: unknown;
      }) {
        return yield* owner
          .one(OAuthUserRow, (k) =>
            k
              .selectFrom(
                sql<UserRow>`app_private.link_or_register_user(
            null,
            ${values.service},
            ${values.identifier},
            ${JSON.stringify(values.profile)}::json,
            ${JSON.stringify(values.tokens)}::json
          )`.as("u"),
              )
              .selectAll(),
          )
          .pipe(
            onSqlState({
              // Registering another account on the existing verified address is refused.
              EMTKN: () => new OAuthEmailTaken(),
            }),
          );
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

const appleScopes = ["name", "email"];

export type OAuthProvider = "google" | "apple";

type OAuthRequestState = {
  state: string;
  redirect?: string;
  codeVerifier?: string;
};

const OAuthRequestStateSchema = S.Struct({
  state: S.String,
  redirect: S.optional(S.String),
  codeVerifier: S.optional(S.String),
});

const appleIssuer = "https://appleid.apple.com";

const appleJwks = createRemoteJWKSet(new URL(`${appleIssuer}/auth/keys`));

function normalizeRedirect(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  if (!value.startsWith("/") || value.startsWith("//")) return undefined;
  return value;
}

function getRootOrigin(rootUrl: string): URL {
  return new URL(rootUrl);
}

const appleConfigEffect = Effect.gen(function* () {
  return {
    clientId: yield* Config.NonEmptyString("APPLE_CLIENT_ID"),
    teamId: yield* Config.NonEmptyString("APPLE_TEAM_ID"),
    keyId: yield* Config.NonEmptyString("APPLE_KEY_ID"),
    privateKey: yield* Config.Redacted("APPLE_PRIVATE_KEY"),
  };
}).pipe(
  Effect.mapError(
    () =>
      new ServiceUnavailable({ message: "Apple OAuth is not configured", reason: "misconfigured" }),
  ),
);

const normalizeApplePrivateKey = Effect.fnUntraced(function* (privateKey: string) {
  const normalizedPem = privateKey.replaceAll("\\n", "\n").trim();
  if (!normalizedPem) {
    return yield* new ServiceUnavailable({
      message: "Apple OAuth is not configured",
      reason: "misconfigured",
    });
  }
  const base64 = normalizedPem
    .replace("-----BEGIN PRIVATE KEY-----", "")
    .replace("-----END PRIVATE KEY-----", "")
    .replace(/\s+/g, "");
  if (!base64) {
    return yield* Effect.die(new Error("Apple OAuth private key is invalid"));
  }
  return Uint8Array.from(Buffer.from(base64, "base64"));
});

const getAppleClientEffect = Effect.fnUntraced(function* (rootUrl: string) {
  const appleConfig = yield* appleConfigEffect;
  const privateKey = yield* normalizeApplePrivateKey(Redacted.value(appleConfig.privateKey));
  return new Apple(
    appleConfig.clientId,
    appleConfig.teamId,
    appleConfig.keyId,
    privateKey,
    `${rootUrl}/api/oauth/apple/callback`,
  );
});

export function encodeOAuthState(value: OAuthRequestState): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

export function decodeOAuthState(value: unknown): OAuthRequestState | null {
  if (typeof value !== "string" || !value) return null;
  const parsed = S.decodeOption(S.fromJsonString(OAuthRequestStateSchema))(
    Buffer.from(value, "base64url").toString("utf8"),
  );
  return Option.match(parsed, {
    onNone: () => null,
    onSome: (state) => ({ ...state, redirect: normalizeRedirect(state.redirect) }),
  });
}

export function getOAuthCookieName(provider: OAuthProvider): `oauth_${OAuthProvider}` {
  return `oauth_${provider}`;
}

export function getOAuthRedirectCookieName(
  provider: OAuthProvider,
): `oauth_${OAuthProvider}_redirect` {
  return `oauth_${provider}_redirect`;
}

export function encodeOAuthRedirect(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

export function decodeOAuthRedirect(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  return normalizeRedirect(Buffer.from(value, "base64url").toString("utf8"));
}

export function getOAuthRedirectTarget(value: unknown): string {
  return normalizeRedirect(value) ?? "/dashboard";
}
