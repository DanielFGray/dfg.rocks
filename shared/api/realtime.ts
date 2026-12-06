import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { Session } from "./guards.js";

export const realtimeGroup = HttpApiGroup.make("realtime")
  // A text/event-stream of realtime events for the signed-in user.
  .add(HttpApiEndpoint.get("events", "/events", {}))
  .middleware(Session)
  .prefix("/api");
