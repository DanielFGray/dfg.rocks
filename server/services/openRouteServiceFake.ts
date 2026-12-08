import { Effect, Layer } from "effect";
import * as S from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

/**
 * Stands in for OpenRouteService in E2E runs, which start with NODE_ENV=test, so no address leaves
 * the test server. It places a text on a flat line, in miles east of the origin:
 *
 * - a text that says "N miles away" (for example "123 Example St, 6 miles away") is N miles out;
 * - a text that says "nowhere" is not found;
 * - any other text, the home base included, is at the origin.
 *
 * A route is the straight distance between two places, so a place N miles out is N miles one way.
 */
const metersPerMile = 1609.344;

const milesOut = (text: string): number | null => {
  if (/nowhere/i.test(text)) return null;
  const match = /(\d+(?:\.\d+)?)\s+miles?\s+away/i.exec(text);
  return match ? Number(match[1]) : 0;
};

const DirectionsRequest = S.fromJsonString(
  S.Struct({
    coordinates: S.Tuple([S.Tuple([S.Finite, S.Finite]), S.Tuple([S.Finite, S.Finite])]),
  }),
);

export const openRouteServiceFakeHttp = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request, url) => {
    const json = (status: number, body: unknown) =>
      HttpClientResponse.fromWeb(request, Response.json(body, { status }));

    if (request.method === "GET" && url.pathname === "/geocode/search") {
      const out = milesOut(url.searchParams.get("text") ?? "");
      return Effect.succeed(
        json(200, {
          features: out === null ? [] : [{ geometry: { coordinates: [out * metersPerMile, 0] } }],
        }),
      );
    }
    if (request.method === "POST" && url.pathname === "/v2/directions/driving-car") {
      const body =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      return S.decodeEffect(DirectionsRequest)(body).pipe(
        Effect.map(({ coordinates: [[fromX], [toX]] }) =>
          json(200, { routes: [{ summary: { distance: Math.abs(toX - fromX) } }] }),
        ),
        Effect.orElseSucceed(() => json(400, { error: "Bad directions request" })),
      );
    }
    return Effect.succeed(json(404, { error: `Not faked: ${request.method} ${url.pathname}` }));
  }),
);
