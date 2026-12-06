import { afterEach, describe, expect, it, vi } from "vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Etag from "effect/http/Etag";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodePath from "@effect/platform-node/NodePath";
import { ConnectionError, SqlError } from "effect/sql/SqlError";
import { ApiPool } from "@danielfgray/stompbox/visitor";
import { Worker } from "../../worker/worker.js";
import * as HttpApi from "effect/http-api/HttpApi";
import { healthGroup } from "../../shared/api/health.js";
import { HealthApiGroupLive } from "../api/health.js";
import { FailureBoundary } from "../../shared/api/failureBoundary.js";
import { toHttpError } from "../dbErrors.js";
import { FailureBoundaryLayer } from "@danielfgray/stompbox/http/server";

// Serves /healthz through the real HttpApi layer. The database is a stub API pool: the handler
// reaches only `unsafe`, so the stub answers that one call. The worker stub reports its running state.
// The health group alone, under the contract's id, so the handler group built for the contract fits it.
const healthApi = HttpApi.make("dfg").add(healthGroup);

function healthHandler(unsafe: (...args: never[]) => unknown, workerRunning = true) {
  const api = { unsafe } as unknown as ApiPool["Service"];
  const worker = { isRunning: Effect.succeed(workerRunning) };
  const layer = HttpApiBuilder.layer(healthApi).pipe(
    Layer.provide(HealthApiGroupLive),
    Layer.provide(FailureBoundaryLayer.make(FailureBoundary, toHttpError)),
    Layer.provide(
      Layer.mergeAll(NodeFileSystem.layer, NodeHttpPlatform.layer, NodePath.layer, Etag.layer),
    ),
  );
  const { handler } = HttpRouter.toWebHandler(layer, { disableLogger: true });
  const services = Context.make(ApiPool, api).pipe(Context.add(Worker, worker));
  return (request: Request) => handler(request, services);
}

const healthRequest = () => new Request("http://localhost/healthz");

describe("GET /healthz", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("answers 200 with the commit when the database answers", async () => {
    vi.stubEnv("GIT_COMMIT", "3f9c2ab");
    const handler = healthHandler(() => Effect.succeed([{ one: 1 }]));

    const response = await handler(healthRequest());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok", commit: "3f9c2ab" });
  });

  it("answers 503 naming the database when the database is unreachable", async () => {
    vi.stubEnv("GIT_COMMIT", "3f9c2ab");
    const handler = healthHandler(() =>
      Effect.fail(
        new SqlError({
          reason: new ConnectionError({ cause: new Error("connection refused") }),
        }),
      ),
    );

    const response = await handler(healthRequest());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      status: "error",
      commit: "3f9c2ab",
      failed: ["database"],
    });
  });

  it("answers 503 naming the worker when the worker runner has stopped", async () => {
    vi.stubEnv("GIT_COMMIT", "3f9c2ab");
    const handler = healthHandler(() => Effect.succeed([{ one: 1 }]), false);

    const response = await handler(healthRequest());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      status: "error",
      commit: "3f9c2ab",
      failed: ["worker"],
    });
  });
});
