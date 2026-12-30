import * as BunHttpServer from "@effect/platform-bun/BunHttpServer";
import { Config, Context, Effect, Layer } from "effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import type { Scope } from "effect/Scope";
import { builtSite } from "./built.js";
import { viteSite } from "./vite.js";
import type { App } from "../app.js";

/** The TanStack Start server entry (app/server.ts) as the shell sees it. */
export type ServerEntry = (typeof import("../../app/server.js"))["default"];

type Handler = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  HttpServerError.HttpServerError,
  HttpServerRequest.HttpServerRequest | Scope
>;

/**
 * The application as the process shell serves it. `api` answers /api and /healthz; `pages` answers
 * every other path: client files, then TanStack Start. The production shell (server/main.ts) takes
 * both from the build; the development shell (server/dev.ts) from Vite.
 */
export class Site extends Context.Service<
  Site,
  {
    readonly api: Handler;
    readonly pages: Handler;
    /** Ends the responses that stay open until the server ends them, such as event streams. */
    readonly endStreams: Effect.Effect<void>;
  }
>()("dfg-rocks/site", {
  make: Effect.gen(function* () {
    const mode = yield* Config.String("NODE_ENV");
    return yield* mode === "production" ? builtSite : viteSite;
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
  static readonly layerBuilt = Layer.effect(this, builtSite);
  static readonly layerVite = Layer.effect(this, viteSite);
}

// How long requests in flight have to finish once the server stops. The platform (Nomad) kills the
// process 5 seconds after its stop signal, and the job runner and pools still have to close.
const DRAIN_TIMEOUT = "3 seconds";

/**
 * Serves a Site over HTTP. On SIGTERM or SIGINT the open streams end, the server stops taking
 * requests and waits for those in flight, then the job runner stops, then the database pools close.
 * The layers release in that order, the reverse of the order they are built in.
 */
export const serveSite = <E>(site: Layer.Layer<Site, E>, options: { readonly host: string }) => {
  const server = HttpRouter.serve(routes, { disableLogger: true }).pipe(
    Layer.provide(
      BunHttpServer.layerConfig({
        port: Config.Port("PORT").pipe(Config.withDefault(3000)),
        hostname: Config.String("HOST").pipe(Config.withDefault(options.host)),
        gracefulShutdownTimeout: Config.succeed(DRAIN_TIMEOUT),
      }),
    ),
  );
  // Built after the server, so released before it: a stream still open holds the drain.
  const endStreamsFirst = Layer.effectDiscard(
    Effect.gen(function* () {
      const { endStreams } = yield* Site;
      yield* Effect.addFinalizer(() => endStreams);
    }),
  );
  return endStreamsFirst.pipe(Layer.provide(server), Layer.provide(site));
};

/**
 * Hands a request to TanStack Start, with the application's services in its request context. Server
 * functions run their Effects on those services (app/lib/serverEffect.ts).
 */
export const startPage = (fetch: ServerEntry["fetch"], services: App["Service"]["services"]) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.toWeb(yield* HttpServerRequest.HttpServerRequest).pipe(
      Effect.mapError((reason) => new HttpServerError.HttpServerError({ reason })),
    );
    const response = yield* Effect.promise(async () => fetch(request, { context: { services } }));
    return HttpServerResponse.fromWeb(response);
  });

const routes = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const site = yield* Site;
    // An unknown /api path answers the API's 404, never a page. "/api/*" also matches "/api".
    yield* router.add("*", "/api/*", site.api);
    yield* router.add("*", "/healthz", site.api);
    yield* router.add("*", "*", site.pages);
  }),
);
