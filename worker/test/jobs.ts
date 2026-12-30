// @entrypoint: worker tests invoke graphile callbacks through their captured service context.
import { NodeServices } from "@effect/platform-node";
import { ConfigProvider, Effect, Layer, Logger, ManagedRuntime, Schema } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type { JobInfo } from "@danielfgray/stompbox/worker";
import { WorkerJobs } from "../worker.js";
import { GoogleCalendar } from "../../server/services/googleCalendar.js";
import { HomeAddresses } from "../../server/services/homeAddresses.js";
import { DrivingRoutes } from "../../server/services/drivingRoutes.js";
import { openRouteServiceFakeHttp } from "../../server/services/openRouteServiceFake.js";
import { testDatabaseEnv } from "../../scripts/testDatabase.js";
import { databaseLayer } from "../../server/databaseLayer.js";
import { Notices } from "../../server/services/notices.js";
import { Push } from "../../server/services/push.js";
import { PushFake } from "../../server/services/pushFake.js";

/** Builds the production job list without starting a runner. */
export const workerTestLayer = WorkerJobs.layer.pipe(
  Layer.provide(GoogleCalendar.layer),
  // Pushes go to the fake push service, which keeps them for the test to read.
  Layer.provideMerge(
    Push.layer.pipe(
      Layer.provide(PushFake.layerHttp),
      Layer.provide(Notices.layer),
      Layer.provideMerge(PushFake.layer),
    ),
  ),
  // OpenRouteService answers from its fake, so a job test sends no request out.
  Layer.provide(
    HomeAddresses.layerNoDeps.pipe(
      Layer.provide(DrivingRoutes.layerWithHttp(openRouteServiceFakeHttp)),
    ),
  ),
  Layer.provide(databaseLayer),
  Layer.provide(NodeServices.layer),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        ...process.env,
        ...testDatabaseEnv(),
        MAIL_PROVIDER: "capture",
        // The job needs a key to call OpenRouteService; its fake accepts any.
        OPENROUTESERVICE_API_KEY: "test-fake-key",
      }),
    ),
  ),
);

export const jobRun = (name: string, queuedAt = new Date()): JobInfo => ({
  abortSignal: new AbortController().signal,
  job: { id: "test-job", task_identifier: name, attempts: 1, created_at: queuedAt },
});

export class JobTestError extends Schema.TaggedError<
  JobTestError,
  { readonly brand: unique symbol }
>()("JobTestError", { cause: Schema.Defect() }) {}

/** The same callback graphile invokes, with production service implementations. */
export const runWorkerJob = <K extends keyof WorkerJobs["Service"]>(
  name: K,
  payload: unknown,
  queuedAt = new Date(),
) =>
  WorkerJobs.use((jobs) =>
    Effect.tryPromise({
      try: () => jobs[name](payload, jobRun(name, queuedAt)),
      catch: (cause) => new JobTestError({ cause }),
    }),
  ).pipe(Effect.provide(workerTestLayer));

/** Bun's asynchronous test boundary shares one scoped job context. */
export const workerTestRuntime = () => ManagedRuntime.make(workerTestLayer);

/**
 * For tests that send payloads a job must reject. The runner logs each rejection as
 * "The job failed", which reads as a fault in a run's output, so this context has no logger.
 */
export const rejectionTestRuntime = () =>
  ManagedRuntime.make(workerTestLayer.pipe(Layer.provide(Logger.layer([]))));
