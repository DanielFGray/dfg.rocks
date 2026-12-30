import { Context, Effect, Ref } from "effect";
import { Scope } from "effect/Scope";
import * as ScopedRef from "effect/ScopedRef";
import * as Semaphore from "effect/Semaphore";

/** The module that builds the application (server/app.ts), as the module runner loads it. */
interface AppModule<A, E> {
  readonly App: { readonly make: Effect.Effect<A, E, Scope> };
}

/**
 * Builds the application and keeps it up to date with its source.
 *
 * - `app` gives the application to answer a request with. When `importApp` gives a new module, it
 *   builds the application again from that module and releases the old one.
 * - `stop` gives the application that is serving, and from then on `app` gives that one too, with
 *   no import and no build: an edit that no request has picked up yet is left alone, and what the
 *   requests in flight use stays open until the scope closes. A rebuild that has started finishes
 *   first.
 */
export const liveApp = Effect.fnUntraced(function* <A, E>(
  importApp: Effect.Effect<AppModule<A, E>>,
) {
  // A rebuild runs in the fiber of the request that finds the new module, and a layer keeps the
  // context it is built in. So each build gets the shell's context in place of the fiber's:
  // with that request in it, the application would read that request in answering every other.
  const shell = yield* Effect.context();
  const build = (module: AppModule<A, E>) =>
    Effect.flatMap(Effect.scope, (scope) =>
      module.App.make.pipe(
        Effect.map((app) => ({ module, app })),
        Effect.setContext(Context.add(shell, Scope, scope)),
      ),
    );

  const current = yield* ScopedRef.fromAcquire(Effect.flatMap(importApp, build));
  const stopped = yield* Ref.make(false);
  // One at a time, import included: an import that finished late could otherwise bring back the
  // module from before an edit.
  const turn = yield* Semaphore.make(1);

  const app = Effect.gen(function* () {
    const live = yield* ScopedRef.get(current);
    if (yield* Ref.get(stopped)) return live.app;
    const module = yield* importApp;
    if (live.module === module) return live.app;
    yield* Effect.logInfo("Server code changed; building the application again");
    // A failed build keeps the old application, and the request answers 500.
    yield* ScopedRef.set(current, build(module)).pipe(
      Effect.tapCause((cause) => Effect.logError("The application did not build", cause)),
      Effect.orDie,
    );
    return (yield* ScopedRef.get(current)).app;
  }).pipe(turn.withPermit);

  const stop = Ref.set(stopped, true).pipe(
    Effect.andThen(ScopedRef.get(current)),
    Effect.map((live) => live.app),
    turn.withPermit,
  );

  return { app, stop };
});
