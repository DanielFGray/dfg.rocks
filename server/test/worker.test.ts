import { expect, it } from "@effect/vitest";
import { Cause, ConfigProvider, Effect, Exit, Layer, Result } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { NodeServices } from "@effect/platform-node";
import { OwnerPool } from "@danielfgray/stompbox/visitor";
import { WorkerError } from "@danielfgray/stompbox/worker";
import { OwnerDatabase } from "../databases.js";
import { Worker } from "../../worker/worker.js";

it.effect("fails the layer when the worker runner cannot start", () =>
  Effect.gen(function* () {
    const rootDatabase = OwnerDatabase.layer.pipe(Layer.provide(OwnerPool.layer));
    const worker = Worker.layer.pipe(
      Layer.provide(rootDatabase),
      Layer.provide(NodeServices.layer),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            DATABASE_URL: "postgres://worker:worker@127.0.0.1:1/unavailable",
            NODE_ENV: "test",
            MAIL_PROVIDER: "capture",
          }),
        ),
      ),
    );
    const result = yield* Effect.exit(Effect.scoped(Layer.build(worker)));
    expect(Exit.isFailure(result)).toBe(true);
    expect(Exit.isFailure(result) && isWorkerError(result.cause)).toBe(true);
  }),
);

/** The cause holds the runner's refusal, not a config failure on the way to it. */
const isWorkerError = (cause: Cause.Cause<unknown>): boolean => {
  const found = Cause.findError(cause);
  return Result.isSuccess(found) && (found.success as { _tag?: string })._tag === "WorkerError";
};
