import { expect, it } from "@effect/vitest";
import { Effect, Layer, Ref, Schema } from "effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { liveApp } from "../shell/liveApp.js";

const Api = HttpApi.make("api").add(
  HttpApiGroup.make("visitors").add(
    HttpApiEndpoint.get("greet", "/greet/:name", {
      params: { name: Schema.String },
      headers: { "x-visitor": Schema.String },
      success: Schema.String,
    }),
  ),
);

const routes = HttpApiBuilder.layer(Api).pipe(
  Layer.provide(
    HttpApiBuilder.group(Api, "visitors", (handlers) =>
      handlers.handle("greet", ({ params, headers }) =>
        Effect.succeed(`${params.name} ${headers["x-visitor"]}`),
      ),
    ),
  ),
);

/** A new object on each call, as the module runner gives a new module after an edit. */
const appModule = () => ({
  App: {
    make: HttpRouter.toHttpEffect(routes).pipe(Effect.provide(HttpServer.layerServices)),
  },
});

const get = (path: string, visitor: string) =>
  HttpServerRequest.fromWeb(
    new Request(`http://api.internal${path}`, { headers: { "x-visitor": visitor } }),
  );

// The first request after an edit builds the application, so that request must not become part of
// what the application was built with: its routes and handlers would answer it for ever.
it.effect("after a rebuild, answers each request from its own path and headers", () =>
  Effect.gen(function* () {
    const loaded = yield* Ref.make(appModule());
    const { app } = yield* liveApp(Ref.get(loaded));
    const answer = (request: HttpServerRequest.HttpServerRequest) =>
      app.pipe(
        Effect.flatten,
        Effect.map((response) => HttpServerResponse.toWeb(response)),
        Effect.flatMap((response) => Effect.promise(() => response.json())),
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        Effect.scoped,
      );

    yield* Ref.set(loaded, appModule());
    expect(yield* answer(get("/greet/first", "one"))).toBe("first one");
    expect(yield* answer(get("/greet/second", "two"))).toBe("second two");
  }),
);

// Ctrl-C after an edit that no request has asked for yet. The edit may not even load.
it.effect("once stopped, keeps the serving application open and leaves a pending edit alone", () =>
  Effect.gen(function* () {
    const log = yield* Ref.make<ReadonlyArray<string>>([]);
    const record = (entry: string) => Ref.update(log, (entries) => [...entries, entry]);
    const generation = (name: string) => ({
      App: {
        make: Effect.acquireRelease(Effect.as(record(`build ${name}`), name), () =>
          record(`release ${name}`),
        ),
      },
    });
    const imported = yield* Ref.make(Effect.succeed(generation("serving")));

    yield* Effect.gen(function* () {
      const { app, stop } = yield* liveApp(Effect.flatten(Ref.get(imported)));
      yield* Ref.set(imported, Effect.succeed(generation("edited")));
      expect(yield* stop).toBe("serving");

      // A request in flight asks for the application while the server drains.
      expect(yield* app).toBe("serving");
      yield* Ref.set(imported, Effect.die("the edit does not load"));
      expect(yield* app).toBe("serving");
      yield* record("drained");
    }).pipe(Effect.scoped);

    expect(yield* Ref.get(log)).toEqual(["build serving", "drained", "release serving"]);
  }),
);
