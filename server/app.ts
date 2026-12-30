import { Context, Effect, Layer } from "effect";
import { applicationLayer } from "./runtime.js";
import { InProcessApi } from "./inProcessApi.js";
import { Realtime } from "./services/realtime.js";
import { Worker } from "../worker/worker.js";

/**
 * Builds one generation of the application and closes its worker before its services.
 * The process shell builds it inside the tracing layer (`serveSite` in server/shell/site.ts),
 * so its API handler, server functions and worker jobs inherit that one tracer and logger.
 */
export class App extends Context.Service<App>()("dfg-rocks/app", {
  make: Effect.gen(function* () {
    const services = yield* Layer.build(
      InProcessApi.layer.pipe(
        Layer.provideMerge(Worker.layer),
        Layer.provideMerge(applicationLayer),
      ),
    );
    return {
      api: Context.get(services, InProcessApi).handler,
      services,
      /** Ends the responses that otherwise stay open, so the HTTP server can drain. */
      endStreams: Context.get(services, Realtime).close,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
