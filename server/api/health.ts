import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { Config, Effect } from "effect";
import { ApiPool } from "../pools.js";
import { HealthUnavailableError } from "../../shared/api/health.js";
import { Contract } from "../../shared/httpApi.js";
import { Worker } from "../../worker/worker.js";

// How long the database check may take before the platform sees the app as down.
const DATABASE_CHECK_TIMEOUT = "2 seconds";

export const HealthApiGroupLive = HttpApiBuilder.group(Contract, "health", (handlers) =>
  Effect.map(Config.NonEmptyString("GIT_COMMIT").pipe(Config.withDefault("unknown")), (commit) =>
    handlers.handle(
      "healthz",
      Effect.fnUntraced(function* () {
        return yield* Effect.gen(function* () {
          // The API login's pool is the one requests reach through `Visitor.run`; an outage
          // there fails every request, so `/healthz` must answer 503 when it cannot answer.
          const api = yield* ApiPool;
          const databaseDown = yield* api.unsafe("select 1").pipe(
            Effect.timeout(DATABASE_CHECK_TIMEOUT),
            Effect.as(false),
            Effect.catch((cause) =>
              Effect.logError("Health check: database unreachable", cause).pipe(Effect.as(true)),
            ),
          );
          const worker = yield* Worker;
          const workerRunning = yield* worker.isRunning;
          const failed = [
            ...(databaseDown ? ["database"] : []),
            ...(!workerRunning ? ["worker"] : []),
          ];
          if (failed.length > 0) {
            return yield* new HealthUnavailableError({ commit, failed });
          }
          return { status: "ok" as const, commit };
        }).pipe(Effect.withTracerEnabled(false));
      }),
    ),
  ),
);
