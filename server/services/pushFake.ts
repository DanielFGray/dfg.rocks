import { Context, Effect, Layer } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

/** One push the fake received: where it went, its headers, and its encrypted body. */
export type FakePush = {
  readonly endpoint: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
};

/**
 * Stands in for the browsers' push services in tests and E2E runs (NODE_ENV=test), so no push
 * leaves the test server. It keeps each push it receives until `reset`, and answers 201, or 410
 * (the subscription is gone) for an endpoint whose path holds `/gone`.
 */
export class PushFake extends Context.Service<PushFake>()("dfg-rocks/pushFake", {
  make: Effect.sync(() => {
    const received: FakePush[] = [];
    return {
      /** The HttpClient Push uses in place of the network. */
      http: HttpClient.make((request, url) =>
        Effect.sync(() => {
          received.push({
            endpoint: url.href,
            headers: { ...request.headers },
            body: request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array(),
          });
          const status = url.pathname.includes("/gone") ? 410 : 201;
          return HttpClientResponse.fromWeb(request, new Response(null, { status }));
        }),
      ),
      /** The pushes received since the last reset. */
      received: Effect.sync(() => [...received]),
      reset: Effect.sync(() => {
        received.length = 0;
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
  /** The fake's HttpClient, from the PushFake in context. */
  static readonly layerHttp = Layer.effect(
    HttpClient.HttpClient,
    PushFake.use((fake) => Effect.succeed(fake.http)),
  );
}
