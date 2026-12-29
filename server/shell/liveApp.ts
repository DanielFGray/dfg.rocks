import { Context, Effect } from "effect";
import { Scope } from "effect/Scope";
import * as ScopedRef from "effect/ScopedRef";
import * as Semaphore from "effect/Semaphore";

/** The module that builds the application (server/app.ts), as the module runner loads it. */
interface AppModule<A, E> {
  readonly App: { readonly make: Effect.Effect<A, E, Scope> };
}

/**
 * Builds the application, and gives an Effect of the one to answer a request with. When
 * `importApp` gives a new module, that Effect builds the application again from it and releases
 * the old one.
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
  const rebuild = yield* Semaphore.make(1);
  return Effect.flatMap(importApp, (module) =>
    rebuild.withPermit(
      Effect.gen(function* () {
        const live = yield* ScopedRef.get(current);
        if (live.module === module) return live.app;
        yield* Effect.logInfo("Server code changed; building the application again");
        // A failed build keeps the old application, and the request answers 500.
        yield* ScopedRef.set(current, build(module)).pipe(
          Effect.tapCause((cause) => Effect.logError("The application did not build", cause)),
          Effect.orDie,
        );
        return (yield* ScopedRef.get(current)).app;
      }),
    ),
  );
});
