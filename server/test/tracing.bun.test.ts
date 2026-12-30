// @entrypoint: the stand-in Start callback runs Effects on its request context.
import { expect, test } from "bun:test";
import { ConfigProvider, Context, Effect, Layer, Schema } from "effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { serveSite, Site, startPage } from "../shell/site.js";
import type { App } from "../app.js";
import { runPlatform } from "./framework.js";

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
                traceId: Schema.String,
                spanId: Schema.String,
                parentSpanId: Schema.optionalKey(Schema.String),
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

const LogExport = Schema.fromJsonString(
  Schema.Struct({
    resourceLogs: Schema.Array(
      Schema.Struct({
        scopeLogs: Schema.Array(
          Schema.Struct({
            logRecords: Schema.Array(
              Schema.Struct({
                attributes: Schema.Array(
                  Schema.Struct({
                    key: Schema.String,
                    value: Schema.Struct({
                      stringValue: Schema.optionalKey(Schema.String),
                      intValue: Schema.optionalKey(Schema.Int),
                    }),
                  }),
                ),
                body: Schema.Struct({ stringValue: Schema.optionalKey(Schema.String) }),
                traceId: Schema.optionalKey(Schema.String),
                spanId: Schema.optionalKey(Schema.String),
              }),
            ),
          }),
        ),
      }),
    ),
  }),
);

test("serveSite exports correlated page spans once, redacts credentials and logs only failing health probes", async () => {
  const bodies: Array<{ path: string; body: string }> = [];
  const collector = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      bodies.push({ path: new URL(request.url).pathname, body: await request.text() });
      return Response.json({});
    },
  });

  try {
    // Config.Port requires a positive port, so obtain a free port before building serveSite.
    const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const address = reservation.url.href;
    const port = reservation.port;
    await reservation.stop(true);
    const config = ConfigProvider.fromUnknown({
      NODE_ENV: "production",
      HOST: "127.0.0.1",
      PORT: String(port),
      OTEL_TRACES_EXPORTER: "otlp",
      OTEL_LOGS_EXPORTER: "otlp",
      OTEL_EXPORTER_OTLP_ENDPOINT: collector.url.href,
    });
    // The callback needs no application services; it only exercises the request telemetry context.
    const services = Context.empty() as App["Service"]["services"];
    let apiResponse = HttpServerResponse.text("api");
    const site = Layer.succeed(Site, {
      api: Effect.sync(() => apiResponse),
      endStreams: Effect.void,
      pages: startPage(async (_request, { context }) => {
        await Effect.runPromiseWith(context.services)(
          Effect.log("page callback").pipe(Effect.withSpan("Page.callback")),
        );
        return new Response("page");
      }, services),
    });
    const server = serveSite(site, { host: "127.0.0.1" }).pipe(
      Layer.provide(ConfigProvider.layer(config)),
    );

    await runPlatform(
      Effect.gen(function* () {
        yield* Layer.build(server);
        for (const [path, expected] of [
          ["/api/anything?token=api-canary", "api"],
          ["/reset-password?token=reset-canary", "page"],
          ["/accept-invite?id=1&code=invite-canary", "page"],
          ["/login?redirect=%2Fconfirm-delete-account%3Ftoken%3Dnested-canary", "page"],
          ["/healthz", "api"],
        ] as const) {
          const response = yield* Effect.promise(() =>
            fetch(new URL(path, address), {
              headers: {
                "x-ui-action": "courses.create",
                "x-ui-feature": "courses",
                cookie: "session=cookie-canary",
                referer: "https://example.com/?token=referer-canary",
              },
            }),
          );
          expect(response.status).toBe(200);
          expect(yield* Effect.promise(() => response.text())).toBe(expected);
        }
        apiResponse = HttpServerResponse.text("down", { status: 503 });
        const failed = yield* Effect.promise(() => fetch(new URL("/healthz", address)));
        expect(failed.status).toBe(503);
        expect(yield* Effect.promise(() => failed.text())).toBe("down");
      }).pipe(Effect.scoped),
    );
    // Releasing the serve scope flushes all pending exports.
    const payload = bodies.map(({ body }) => body).join("\n");
    for (const canary of [
      "api-canary",
      "reset-canary",
      "invite-canary",
      "nested-canary",
      "cookie-canary",
      "referer-canary",
    ]) {
      expect(payload).not.toContain(canary);
    }
    const logs = bodies
      .filter(({ path }) => path === "/v1/logs")
      .flatMap(({ body }) => Schema.decodeSync(LogExport)(body).resourceLogs)
      .flatMap(({ scopeLogs }) => scopeLogs)
      .flatMap(({ logRecords }) => logRecords);
    const responses = logs
      .filter(({ body }) => body.stringValue === "Sent HTTP response")
      .map(({ attributes }) =>
        Object.fromEntries(
          attributes.map(({ key, value }) => [key, value.stringValue ?? value.intValue]),
        ),
      );
    expect(responses).toHaveLength(5);
    for (const path of [
      "/api/anything",
      "/reset-password",
      "/accept-invite",
      "/login",
      "/healthz",
    ]) {
      expect(responses).toContainEqual(
        expect.objectContaining({
          "http.method": "GET",
          "http.url": path,
          "http.status": path === "/healthz" ? 503 : 200,
        }),
      );
    }
    const pageLogs = logs.filter(({ body }) => body.stringValue === "page callback");
    expect(pageLogs).toHaveLength(3);
    const spans = bodies
      .filter(({ path }) => path === "/v1/traces")
      .flatMap(({ body }) => Schema.decodeSync(TraceExport)(body).resourceSpans)
      .flatMap(({ scopeSpans }) => scopeSpans)
      .flatMap(({ spans }) => spans);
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
    expect(
      apiSpans[0]!.attributes
        .filter(({ key }) => key.startsWith("http.request.header."))
        .map(({ key, value }) => [key, value.stringValue]),
    ).toEqual([
      ["http.request.header.x-ui-action", "courses.create"],
      ["http.request.header.x-ui-feature", "courses"],
    ]);
    const pageSpans = spans.filter(({ name }) => name === "Page.callback");
    expect(pageSpans).toHaveLength(3);
    for (const path of ["/reset-password", "/accept-invite", "/login"]) {
      const requestSpans = spansFor(path);
      expect(requestSpans).toHaveLength(1);
      const request = requestSpans[0]!;
      expect(
        pageSpans.filter(
          (page) => page.traceId === request.traceId && page.parentSpanId === request.spanId,
        ),
      ).toHaveLength(1);
    }
    for (const page of pageSpans) {
      expect(
        pageLogs.filter((log) => log.traceId === page.traceId && log.spanId === page.spanId),
      ).toHaveLength(1);
    }
    expect(spansFor("/healthz")).toEqual([]);
  } finally {
    await collector.stop(true);
  }
}, 30_000);
