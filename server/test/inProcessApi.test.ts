import { expect, it } from "@effect/vitest";
import { Context, Effect, Exit, Layer } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import { Contract } from "../../shared/httpApi.js";
import { InProcessApi } from "../inProcessApi.js";
import { applicationLayer } from "../runtime.js";
import { Worker } from "../../worker/worker.js";

// Each path parameter gets a well-formed UUID so the request reaches the route's handler; an id
// that matches no row then answers the route's own 404 rather than failing on a malformed uuid.
const pathParameter = "00000000-0000-0000-0000-000000000000";

/** Every endpoint the server promises, with each path parameter given a value. */
const contractRoutes = Object.values(Contract.groups).flatMap((group) =>
  Object.values(group.endpoints).map((endpoint) => ({
    method: endpoint.method,
    path: endpoint.path.replace(/:[A-Za-z]+/g, pathParameter),
  })),
);

it.layer(
  InProcessApi.layer.pipe(
    Layer.provideMerge(Layer.succeed(Worker, { isRunning: Effect.succeed(true) })),
    Layer.provideMerge(applicationLayer),
  ),
)("in-process API", (it) => {
  // `HttpRouter.toHttpEffect` builds a router of its own, so a route the API layer fails to
  // register answers RouteNotFound and every server function that calls it fails. Pin the whole
  // contract, not the handful of routes the other tests happen to call.
  it.effect("answers every route in the contract", () =>
    Effect.gen(function* () {
      const { handler } = yield* InProcessApi;
      const unanswered: string[] = [];
      for (const { method, path } of contractRoutes) {
        const request = new Request(`http://api.internal${path}`, { method });
        const exit = yield* handler.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(request),
          ),
          Effect.scoped,
          Effect.exit,
        );
        if (!Exit.isSuccess(exit)) unanswered.push(`${method} ${path}`);
      }
      // An empty contract would pass the assertion below without testing anything.
      expect(contractRoutes.length).toBeGreaterThan(0);
      expect(unanswered).toEqual([]);
    }),
  );

  // A development rebuild builds the application during a request, so its context carries that
  // request's HttpServerRequest. The handler must still route each later request by its own path.
  it.effect("answers a request by its own path when built during another request", () =>
    Effect.gen(function* () {
      const buildRequest = HttpServerRequest.fromWeb(new Request("http://api.internal/healthz"));
      const built = yield* Layer.build(Layer.fresh(InProcessApi.layer)).pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, buildRequest),
      );
      const { handler } = Context.get(built, InProcessApi);
      const response = yield* handler.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(new Request("http://api.internal/api/me/notices")),
        ),
        Effect.scoped,
      );
      expect(response.status).toBe(401);
    }),
  );
});
