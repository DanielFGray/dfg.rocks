import { Context, Effect, Layer } from "effect";
import { Denied } from "../../shared/api/errors.js";
import { GoogleIdentity } from "./googleIdentity.js";

/**
 * Stands in for Google sign-in in E2E runs, which start with NODE_ENV=test. The "Google" page is
 * the app's own callback, so the browser comes straight back, signed in as the account the test
 * named with `signInAs`.
 */
export class GoogleIdentityFake extends Context.Service<GoogleIdentityFake>()(
  "dfg-rocks/googleIdentityFake",
  {
    make: Effect.sync(() => {
      let account: { email: string; name: string } | null = null;
      return {
        signInAs: (next: { email: string; name: string }) =>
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
    Effect.map(this, (fake) => ({
      authorizationUrl: (rootUrl: string, state: string) =>
        Effect.succeed(new URL(`/api/oauth/google/callback?code=fake&state=${state}`, rootUrl)),
      signIn: () =>
        Effect.gen(function* () {
          const account = yield* fake.current;
          if (account === null) {
            return yield* new Denied({ message: "No fake Google account is signed in" });
          }
          return {
            userInfo: { ...account, sub: `fake-${account.email}`, email_verified: true },
            tokens: {},
          };
        }),
    })),
  ).pipe(Layer.provideMerge(this.layer));
}
