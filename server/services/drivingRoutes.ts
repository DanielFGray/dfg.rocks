import { Config, Context, Effect, Layer, Option, Redacted } from "effect";
import * as S from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { ServiceUnavailable } from "@danielfgray/stompbox/http";
import { BadGateway } from "../../shared/api/errors.js";

const openRouteServiceApi = "https://api.openrouteservice.org";
const metersPerMile = 1609.344;

/** The longitude and latitude OpenRouteService returns, in that order. */
const Coordinates = S.Tuple([S.Finite, S.Finite]);
type Coordinates = typeof Coordinates.Type;

// The parts of OpenRouteService's answers this app reads.
const GeocodeAnswer = S.Struct({
  features: S.Array(S.Struct({ geometry: S.Struct({ coordinates: Coordinates }) })),
});
const DirectionsAnswer = S.Struct({
  routes: S.Array(S.Struct({ summary: S.Struct({ distance: S.Finite }) })),
});

const apiKey = Config.Redacted("OPENROUTESERVICE_API_KEY").pipe(
  Effect.mapError(
    () =>
      new ServiceUnavailable({
        message: "OpenRouteService is not configured",
        reason: "misconfigured",
      }),
  ),
);

/**
 * Driving distances from OpenRouteService (openrouteservice.org). Only address text leaves the
 * server: no name, email or account id. The key is read on each call, so a missing key fails the
 * job that needs it and the rest of the server runs.
 */
export class DrivingRoutes extends Context.Service<DrivingRoutes>()("dfg-rocks/drivingRoutes", {
  make: Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;

    const authorized = Effect.fnUntraced(function* (request: HttpClientRequest.HttpClientRequest) {
      const key = yield* apiKey;
      return yield* client.execute(
        HttpClientRequest.setHeader(request, "Authorization", Redacted.value(key)),
      );
    });

    // A transport failure and an unexpected status are the provider's fault; the job retries them.
    const unavailable = (what: string) => () =>
      new BadGateway({ message: `OpenRouteService ${what} failed` });

    /** The coordinates of the best match for an address; none when OpenRouteService finds no place. */
    const geocode = Effect.fn("OpenRouteService.geocode")(
      function* (address: string) {
        const response = yield* authorized(
          HttpClientRequest.get(`${openRouteServiceApi}/geocode/search`, {
            urlParams: { text: address, size: "1" },
          }),
        );
        if (response.status !== 200) return yield* unavailable("Geocoding")();
        const answer = yield* HttpClientResponse.schemaBodyJson(GeocodeAnswer)(response);
        return Option.map(Option.fromNullishOr(answer.features[0]), (f) => f.geometry.coordinates);
      },
      Effect.catchTags({
        HttpClientError: unavailable("Geocoding"),
        SchemaError: unavailable("Geocoding"),
      }),
    );

    /** Driving miles one way between two places; none when there is no road route. */
    const drivingMiles = Effect.fn("OpenRouteService.drivingMiles")(
      function* (from: Coordinates, to: Coordinates) {
        const response = yield* authorized(
          HttpClientRequest.post(`${openRouteServiceApi}/v2/directions/driving-car`).pipe(
            HttpClientRequest.bodyJsonUnsafe({ coordinates: [from, to] }),
          ),
        );
        // 404 is "no routable point near one of the places".
        if (response.status === 404) return Option.none<number>();
        if (response.status !== 200) return yield* unavailable("Routing")();
        const answer = yield* HttpClientResponse.schemaBodyJson(DirectionsAnswer)(response);
        return Option.map(
          Option.fromNullishOr(answer.routes[0]),
          (route) => route.summary.distance / metersPerMile,
        );
      },
      Effect.catchTags({
        HttpClientError: unavailable("Routing"),
        SchemaError: unavailable("Routing"),
      }),
    );

    return { geocode, drivingMiles };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);

  /**
   * The same service over another HTTP client: E2E runs pass a fake, so no request leaves the test
   * server. It builds its own service rather than reuse `layer`, which a memo map may already hold
   * on another client.
   */
  static readonly layerWithHttp = <R>(http: Layer.Layer<HttpClient.HttpClient, never, R>) =>
    Layer.effect(this, this.make).pipe(Layer.provide(http));
}
