import { expect, it } from "@effect/vitest";
import { Effect, Layer, Logger } from "effect";
import { CurrentLogAnnotations } from "effect/References";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Site, siteRoutes } from "../shell/site.js";

type CapturedLog = {
  message: string;
  annotations: Record<string, unknown>;
};

const sentLines = (logs: ReadonlyArray<CapturedLog>) =>
  logs.filter((log) => log.message === "Sent HTTP response");

/** Answers one shell request and returns its response status and the lines it logged. */
const runShell = (api: Effect.Effect<HttpServerResponse.HttpServerResponse>, path: string) =>
  Effect.gen(function* () {
    const logs: Array<CapturedLog> = [];
    const capture = Logger.make<unknown, void>((options) => {
      logs.push({
        message: Array.isArray(options.message)
          ? options.message.join(" ")
          : String(options.message),
        annotations: { ...options.fiber.getRef(CurrentLogAnnotations) },
      });
    });
    const web = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          siteRoutes.pipe(
            Layer.provide(
              Layer.succeed(Site, {
                api,
                pages: Effect.succeed(HttpServerResponse.text("page")),
              }),
            ),
            Layer.provideMerge(Logger.layer([capture])),
          ),
        ),
      ),
      (handler) => Effect.promise(() => handler.dispose()),
    );
    const response = yield* Effect.promise(() =>
      web.handler(new Request(`http://dfg.test${path}`)),
    );
    yield* Effect.promise(() => response.text());
    return { status: response.status, logs };
  }).pipe(Effect.scoped);

it.effect("logs one response line for an API request", () =>
  Effect.gen(function* () {
    const { status, logs } = yield* runShell(
      Effect.succeed(HttpServerResponse.text("ok")),
      "/api/anything",
    );
    expect(status).toBe(200);
    expect(sentLines(logs)).toHaveLength(1);
    expect(sentLines(logs)[0]!.annotations).toMatchObject({
      "http.method": "GET",
      "http.url": "/api/anything",
      "http.status": 200,
    });
  }),
);

it.effect("logs no line for a passing /healthz probe", () =>
  Effect.gen(function* () {
    const { status, logs } = yield* runShell(
      Effect.succeed(HttpServerResponse.text("ok")),
      "/healthz",
    );
    expect(status).toBe(200);
    expect(sentLines(logs)).toEqual([]);
  }),
);

it.effect("logs a response line for a failing /healthz probe", () =>
  Effect.gen(function* () {
    const { status, logs } = yield* runShell(
      Effect.succeed(HttpServerResponse.text("down", { status: 503 })),
      "/healthz",
    );
    expect(status).toBe(503);
    expect(sentLines(logs)).toHaveLength(1);
    expect(sentLines(logs)[0]!.annotations).toMatchObject({
      "http.method": "GET",
      "http.url": "/healthz",
      "http.status": 503,
    });
  }),
);
