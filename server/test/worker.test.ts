import { expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { NodeServices } from "@effect/platform-node";
import { WorkerError } from "@danielfgray/stompbox/worker";
import { OwnerPool } from "../pools.js";
import { Worker } from "../../worker/worker.js";
import { GoogleCalendar } from "../services/googleCalendar.js";
import { HomeAddresses } from "../services/homeAddresses.js";
import { Notices } from "../services/notices.js";
import { Push } from "../services/push.js";

it.effect("fails the layer when the worker runner cannot start", () =>
  Effect.gen(function* () {
    const rootDatabase = OwnerPool.layer;
    const worker = Worker.layer.pipe(
      Layer.provide(GoogleCalendar.layer),
      Layer.provide(HomeAddresses.layer),
      Layer.provide(Push.layer.pipe(Layer.provide(Notices.layer))),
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
    const error = yield* Layer.build(worker).pipe(Effect.scoped, Effect.flip);
    expect(error).toBeInstanceOf(WorkerError);
  }),
);
