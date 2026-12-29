import { Context, Effect, Layer } from "effect";
import { GoogleIdentity } from "./googleIdentity.js";

type FakeGoogleAccount = { email: string; name: string; email_verified?: boolean };

/**
 * Stands in for Google sign-in under NODE_ENV=test once a test names an account with `signInAs`:
 * the "Google" page is then the app's own callback, so the browser comes straight back signed in
 * as that account. With no account named, sign-in is Google's own.
 */
export class GoogleIdentityFake extends Context.Service<GoogleIdentityFake>()(
  "dfg-rocks/googleIdentityFake",
  {
    make: Effect.sync(() => {
      let account: FakeGoogleAccount | null = null;
      return {
        signInAs: (next: FakeGoogleAccount) =>
          Effect.sync(() => {
            account = next;
          }),
        reset: Effect.sync(() => {
          account = null;
        }),
        current: Effect.sync(() => account),
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);

  /** GoogleIdentity over the fake, which stays in the context for the testing API. */
  static readonly layerIdentity = Layer.effect(
    GoogleIdentity,
    Effect.gen(function* () {
      const fake = yield* GoogleIdentityFake;
      const google = yield* GoogleIdentity.make;
      return {
        authorizationUrl: (rootUrl: string, state: string, codeVerifier: string) =>
          Effect.flatMap(fake.current, (account) =>
            account === null
              ? google.authorizationUrl(rootUrl, state, codeVerifier)
              : Effect.succeed(
                  new URL(`/api/oauth/google/callback?code=fake&state=${state}`, rootUrl),
                ),
          ),
        signIn: (rootUrl: string, code: string, codeVerifier: string) =>
          Effect.flatMap(fake.current, (account) =>
            account === null
              ? google.signIn(rootUrl, code, codeVerifier)
              : Effect.succeed({
                  userInfo: {
                    ...account,
                    sub: `fake-${account.email}`,
                    email_verified: account.email_verified ?? true,
                  },
                  tokens: {},
                }),
          ),
      };
    }),
  ).pipe(Layer.provideMerge(this.layer));
}
