import { Config, Effect, Layer } from "effect";
import { DevTools } from "effect/devtools";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as UrlParams from "effect/http/UrlParams";
import * as Otlp from "effect/observability/Otlp";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";
import packageJson from "../package.json" with { type: "json" };

/**
 * Exports the spans, logs and metrics that Effect creates to an OTLP
 * collector. Each signal exports only when the collector is set
 * (`OTEL_EXPORTER_OTLP_ENDPOINT`) and that signal's exporter list names otlp:
 * `OTEL_TRACES_EXPORTER=otlp`, `OTEL_LOGS_EXPORTER=otlp`,
 * `OTEL_METRICS_EXPORTER=otlp`. The endpoint alone exports nothing.
 *
 * Outside production the Effect DevTools also receive every span.
 */
const OtlpLive = Otlp.layerFromConfig({
  resource: {
    serviceName: "dfg.rocks",
    serviceVersion: packageJson.version,
  },
}).pipe(Layer.provide(OtlpSerialization.layerJson), Layer.provide(FetchHttpClient.layer));

const DevToolsLive = Layer.unwrap(
  Effect.gen(function* () {
    const nodeEnv = yield* Config.String("NODE_ENV").pipe(Config.withDefault("development"));
    if (nodeEnv === "production") return Layer.empty;
    return DevTools.layer();
  }),
);

/**
 * The tracer for the whole process: OTLP export, and outside production the
 * DevTools too. The DevTools tracer wraps the tracer current where it is
 * built and replaces it, so it is built on the OTLP layer; built beside it,
 * it would wrap the native tracer and drop OTLP.
 */
export const TracingLayer = DevToolsLive.pipe(Layer.provideMerge(OtlpLive));

/**
 * The request headers the HTTP server's span records, as
 * `http.request.header.<name>`: the UI action and feature that sent the
 * request, so a trace shows which action a request came from. No other header
 * is recorded (cookies and tokens stay out of traces). The tracer reads this
 * per request in the context `serveSite` builds (server/shell/site.ts).
 */
export const RequestTelemetry = Layer.mergeAll(
  Layer.succeed(
    HttpMiddleware.TracerHeaderFilter,
    (name, phase) => phase === "request" && uiHeaders.has(name),
  ),
  // Query values can contain credentials, including URLs inside redirect parameters.
  Layer.succeed(UrlParams.CurrentRedactedNames, [/.*/]),
);

const uiHeaders: ReadonlySet<string> = new Set(["x-ui-action", "x-ui-feature"]);

/**
 * No health probe is traced. The platform probes every few seconds, and a
 * failing probe's Error line already carries its cause. The HTTP tracer reads
 * this rule before routing, so it is provided to the serve layer, not to the
 * health route.
 */
export const HealthUntraced = HttpMiddleware.layerTracerDisabledForUrls(["/healthz"]);
