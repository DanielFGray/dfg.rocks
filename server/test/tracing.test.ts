import { createServer } from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Exit, Layer, Ref, Scope } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { TracingLayer } from "../tracing.js";

/** A server on a free loopback port and a client aimed at it. */
const TestServer = HttpServer.layerTestClient.pipe(
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(
    Layer.succeed(FetchHttpClient.RequestInit, { keepalive: false, redirect: "manual" }),
  ),
  Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1" })),
);

/** A collector that keeps the body of each trace export it receives. */
const collector = Effect.gen(function* () {
  const exports = yield* Ref.make<ReadonlyArray<string>>([]);
  const served = yield* Layer.build(
    HttpRouter.serve(
      HttpRouter.add(
        "POST",
        "/v1/traces",
        HttpServerRequest.HttpServerRequest.use((request) => request.text).pipe(
          Effect.flatMap((body) => Ref.update(exports, (all) => [...all, body])),
          Effect.as(HttpServerResponse.jsonUnsafe({})),
        ),
      ),
      { disableLogger: true, disableListenLog: true },
    ).pipe(Layer.provideMerge(TestServer)),
  );
  const url = yield* HttpServer.addressFormattedWith(Effect.succeed).pipe(Effect.provide(served));
  return { url, exports: Ref.get(exports) };
});

it.live.each(["development", "production"])(
  "TracingLayer exports a span to the OTLP collector when NODE_ENV is %s",
  (nodeEnv) =>
    Effect.gen(function* () {
      const { url, exports } = yield* collector;
      const scope = yield* Scope.make();
      const tracing = yield* Layer.buildWithScope(
        TracingLayer.pipe(
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                NODE_ENV: nodeEnv,
                OTEL_TRACES_EXPORTER: "otlp",
                OTEL_EXPORTER_OTLP_ENDPOINT: url,
              }),
            ),
          ),
        ),
        scope,
      );
      yield* Effect.void.pipe(Effect.withSpan("tracing.test"), Effect.provide(tracing));
      // Closing the scope flushes the exporter.
      yield* Scope.close(scope, Exit.void);
      expect((yield* exports).join("\n")).toContain('"tracing.test"');
    }).pipe(Effect.scoped),
);
