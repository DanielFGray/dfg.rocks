import { createServer } from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Exit, Layer, Ref, Schema, Scope, Tracer } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import {
  HttpClient,
  HttpClientRequest,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { GoogleIdentity } from "../services/googleIdentity.js";
import { checkRateLimit, RateLimit } from "../rateLimit.js";
import { Site, siteRoutes } from "../shell/site.js";
import { HealthUntraced, RequestTelemetry, TracingLayer } from "../tracing.js";

const TraceExport = Schema.fromJsonString(
  Schema.Struct({
    resourceSpans: Schema.Array(
      Schema.Struct({
        scopeSpans: Schema.Array(
          Schema.Struct({
            spans: Schema.Array(
              Schema.Struct({
                name: Schema.String,
                kind: Schema.Int,
                attributes: Schema.Array(
                  Schema.Struct({
                    key: Schema.String,
                    value: Schema.Struct({
                      stringValue: Schema.optionalKey(Schema.String),
                    }),
                  }),
                ),
              }),
            ),
          }),
        ),
      }),
    ),
  }),
);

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

/** Every exported span, across all trace export batches. */
const exportedSpans = (bodies: ReadonlyArray<string>) =>
  Effect.forEach(bodies, (body) => Schema.decodeEffect(TraceExport)(body)).pipe(
    Effect.map((batches) =>
      batches.flatMap((batch) =>
        batch.resourceSpans.flatMap((resource) =>
          resource.scopeSpans.flatMap((scopeSpan) => scopeSpan.spans),
        ),
      ),
    ),
  );

const testSite = (api: Effect.Effect<HttpServerResponse.HttpServerResponse>) =>
  Layer.succeed(Site, {
    api,
    pages: Effect.succeed(HttpServerResponse.text("page")),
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

it.live("siteRoutes exports request spans with safe attributes and skips /healthz", () =>
  Effect.gen(function* () {
    const { url, exports } = yield* collector;
    const config = ConfigProvider.orElse(
      ConfigProvider.fromUnknown({
        NODE_ENV: "production",
        OTEL_TRACES_EXPORTER: "otlp",
        OTEL_EXPORTER_OTLP_ENDPOINT: url,
      }),
      ConfigProvider.fromEnv(),
    );
    const scope = yield* Scope.make();
    const server = yield* Layer.buildWithScope(
      HttpRouter.serve(siteRoutes, { disableLogger: true, disableListenLog: true }).pipe(
        Layer.provideMerge(TestServer),
        Layer.provideMerge(Layer.mergeAll(TracingLayer, RequestTelemetry, HealthUntraced)),
        Layer.provide(
          testSite(Effect.succeed(HttpServerResponse.text("ok"))),
        ),
        Layer.provide(ConfigProvider.layer(config)),
      ),
      scope,
    );
    const request = (path: string, headers?: Record<string, string>) =>
      HttpClient.execute(
        HttpClientRequest.get(path).pipe(
          headers ? HttpClientRequest.setHeaders(headers) : (request) => request,
        ),
      ).pipe(
        Effect.provide(server),
        Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      );

    const apiResponse = yield* request("/api/anything?token=api-canary", {
      "x-ui-action": "courses.create",
      "x-ui-feature": "courses",
      cookie: "session=secret",
    });
    expect(apiResponse.status).toBe(200);
    yield* apiResponse.text;

    for (const path of [
      "/reset-password?token=reset-canary",
      "/accept-invite?id=1&code=invite-canary",
      "/login?redirect=%2Fconfirm-delete-account%3Ftoken%3Dnested-canary",
    ]) {
      const response = yield* request(path);
      expect(response.status).toBe(200);
      yield* response.text;
    }

    const healthResponse = yield* request("/healthz");
    expect(healthResponse.status).toBe(200);
    yield* healthResponse.text;

    // Closing the server scope stops the listener and flushes the OTLP exporter.
    yield* Scope.close(scope, Exit.void);
    const bodies = yield* exports;
    for (const value of ["api-canary", "reset-canary", "invite-canary", "nested-canary"]) {
      expect(bodies.join("\n")).not.toContain(value);
    }
    const spans = yield* exportedSpans(bodies);
    const spansFor = (path: string) =>
      spans.filter(
        (span) =>
          span.kind === 2 &&
          span.attributes.some(
            (attribute) => attribute.key === "url.path" && attribute.value.stringValue === path,
          ),
      );
    const apiSpans = spansFor("/api/anything");
    expect(apiSpans).toHaveLength(1);
    const headerAttributes = apiSpans[0]!.attributes.filter((attribute) =>
      attribute.key.startsWith("http.request.header."),
    );
    expect(
      headerAttributes.map((attribute) => [attribute.key, attribute.value.stringValue]),
    ).toEqual([
      ["http.request.header.x-ui-action", "courses.create"],
      ["http.request.header.x-ui-feature", "courses"],
    ]);
    for (const path of ["/reset-password", "/accept-invite", "/login"]) {
      expect(spansFor(path)).toHaveLength(1);
    }
    expect(spansFor("/healthz")).toEqual([]);
  }).pipe(Effect.scoped),
);

it.effect("each service method makes one span named Feature.method", () =>
  Effect.gen(function* () {
    const names: Array<string> = [];
    const capture = Layer.succeed(
      Tracer.Tracer,
      Tracer.make({
        span(options) {
          names.push(options.name);
          return Tracer.nativeTracer.span(options);
        },
      }),
    );
    const env = Layer.mergeAll(
      capture,
      RateLimit.layerTest,
      GoogleIdentity.layer,
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          GOOGLE_CLIENT_ID: "client-id",
          GOOGLE_CLIENT_SECRET: "client-secret",
        }),
      ),
    );
    yield* Effect.gen(function* () {
      yield* checkRateLimit("login", {});
      yield* GoogleIdentity.use((google) =>
        google.authorizationUrl("https://dfg.test", "state", "verifier"),
      );
    }).pipe(Effect.provide(env));
    expect(names).toEqual(
      expect.arrayContaining(["RateLimit.check", "GoogleIdentity.authorizationUrl"]),
    );
  }),
);
