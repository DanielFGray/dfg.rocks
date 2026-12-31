import { RateLimitError } from "../../shared/api/errors.js";
import { it, expect, describe } from "@effect/vitest";
import { Cause, Effect, Exit, Fiber, Layer, Option } from "effect";
import {
  RateLimiterError,
  RateLimiterStore,
  RateLimitStoreError,
} from "effect/persistence/RateLimiter";
import { TestClock } from "effect/testing";
import { checkRateLimit, clientIdentifierFromHeaders, RateLimit } from "../rateLimit.js";
import { RateLimiterMemory, rateLimiterWithStore, storeTimeout } from "../services/rateLimiter.js";

const headers = { "x-real-ip": "203.0.113.7" };

/** The refusal is a RateLimitError. Exit equality includes span annotations, so compare the error. */
const expectRateLimitError = (exit: Exit.Exit<unknown, unknown>) => {
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) {
    const error = Cause.findErrorOption(exit.cause);
    expect(Option.isSome(error)).toBe(true);
    if (Option.isSome(error)) expect(error.value).toEqual(RateLimitError.new());
  }
};

describe("rateLimit", () => {
  it("identifies the client only by the proxy-set X-Real-Ip", () => {
    expect(
      clientIdentifierFromHeaders({
        "x-real-ip": "198.51.100.8",
        forwarded: "for=203.0.113.7",
        "x-forwarded-for": "203.0.113.7, 10.0.0.9",
        "cf-connecting-ip": "203.0.113.7",
      }),
    ).toBe("198.51.100.8");

    expect(
      clientIdentifierFromHeaders({
        forwarded: "for=203.0.113.7",
        "x-forwarded-for": "203.0.113.7",
      }),
    ).toBeUndefined();
  });

  it.layer(RateLimit.layerCounted.pipe(Layer.provide(RateLimiterMemory)))((it) => {
    it.effect("counts each rule per address and resets with the rule's window", () =>
      Effect.gen(function* () {
        for (let request = 0; request < 10; request++) {
          yield* checkRateLimit("login", headers);
        }

        const exceeded = yield* Effect.exit(checkRateLimit("login", headers));
        expectRateLimitError(exceeded);
        yield* checkRateLimit("login", { "x-real-ip": "198.51.100.8" });
        yield* checkRateLimit("reset-password", headers);

        yield* TestClock.adjust("1 minute");

        yield* checkRateLimit("login", headers);
      }),
    );

    it.effect("limits requests that carry no proxy-set address", () =>
      Effect.gen(function* () {
        for (let request = 0; request < 5; request++) {
          yield* checkRateLimit("magic-link", {});
        }

        const exceeded = yield* Effect.exit(checkRateLimit("magic-link", {}));
        expectRateLimitError(exceeded);
      }),
    );

    // The feedback endpoint's rule: five submissions a minute per address.
    it.effect("limits the sixth feedback submission in the window", () =>
      Effect.gen(function* () {
        for (let request = 0; request < 5; request++) {
          yield* checkRateLimit("feedback", headers);
        }

        const exceeded = yield* Effect.exit(checkRateLimit("feedback", headers));
        expectRateLimitError(exceeded);
      }),
    );

    it.effect("limits verification email resends to five per hour per address", () =>
      Effect.gen(function* () {
        for (let request = 0; request < 5; request++) {
          yield* checkRateLimit("resend-verification", headers);
        }

        const exceeded = yield* Effect.exit(checkRateLimit("resend-verification", headers));
        expectRateLimitError(exceeded);

        yield* TestClock.adjust("1 hour");

        yield* checkRateLimit("resend-verification", headers);
      }),
    );

    it.effect("limits co-parent invites to five per hour per address", () =>
      Effect.gen(function* () {
        for (let request = 0; request < 5; request++) {
          yield* checkRateLimit("family-invite", headers);
        }

        expectRateLimitError(yield* Effect.exit(checkRateLimit("family-invite", headers)));
      }),
    );

    it.effect("limits verify-magic-link and verify-email to ten per minute per address", () =>
      Effect.gen(function* () {
        for (let request = 0; request < 10; request++) {
          yield* checkRateLimit("verify-magic-link", headers);
          yield* checkRateLimit("verify-email", headers);
        }

        expectRateLimitError(yield* Effect.exit(checkRateLimit("verify-magic-link", headers)));
        expectRateLimitError(yield* Effect.exit(checkRateLimit("verify-email", headers)));
      }),
    );
  });

  // Valkey refuses a command, or the client queues commands while it reconnects and never answers.
  describe.each([
    ["fails", Effect.fail(storeFailure())],
    ["does not answer", Effect.never],
  ])("when the store %s", (_, answer) => {
    it.layer(RateLimit.layerCounted.pipe(Layer.provide(storeAnswering(answer))))((it) => {
      it.effect("allows a rule that allows when the store is down", () =>
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(checkRateLimit("login", headers));
          yield* TestClock.adjust(storeTimeout);

          expect(yield* Fiber.await(fiber)).toStrictEqual(Exit.void);
        }),
      );

      it.effect("refuses a rule that denies when the store is down", () =>
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(checkRateLimit("forgot-password", headers));
          yield* TestClock.adjust(storeTimeout);

          expectRateLimitError(yield* Fiber.await(fiber));

          const resendFiber = yield* Effect.forkChild(
            checkRateLimit("resend-verification", headers),
          );
          yield* TestClock.adjust(storeTimeout);

          expectRateLimitError(yield* Fiber.await(resendFiber));

          const inviteFiber = yield* Effect.forkChild(checkRateLimit("family-invite", headers));
          yield* TestClock.adjust(storeTimeout);

          expectRateLimitError(yield* Fiber.await(inviteFiber));
        }),
      );

      it.effect("allows token verification rules when the store is down", () =>
        Effect.gen(function* () {
          const magicFiber = yield* Effect.forkChild(checkRateLimit("verify-magic-link", headers));
          yield* TestClock.adjust(storeTimeout);
          expect(yield* Fiber.await(magicFiber)).toStrictEqual(Exit.void);

          const emailFiber = yield* Effect.forkChild(checkRateLimit("verify-email", headers));
          yield* TestClock.adjust(storeTimeout);
          expect(yield* Fiber.await(emailFiber)).toStrictEqual(Exit.void);
        }),
      );
    });
  });

  it.layer(RateLimit.layerTest)((it) => {
    it.effect("allows every request outside production", () =>
      Effect.gen(function* () {
        for (let request = 0; request < 20; request++) {
          yield* checkRateLimit("login", headers);
        }
      }),
    );
  });
});

function storeFailure() {
  return new RateLimiterError({ reason: new RateLimitStoreError({ message: "Valkey is down" }) });
}

function storeAnswering(answer: Effect.Effect<never, RateLimiterError>) {
  return rateLimiterWithStore(
    Layer.succeed(
      RateLimiterStore,
      RateLimiterStore.of({
        fixedWindow: () => answer,
        tokenBucket: () => answer,
        adaptiveConsume: () => answer,
        adaptiveFeedback: () => answer,
      }),
    ),
  );
}
