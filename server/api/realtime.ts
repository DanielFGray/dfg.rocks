import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Effect, Schedule, Stream } from "effect";
import { Contract } from "../../shared/httpApi.js";
import { CurrentSession } from "../../shared/api/guards.js";
import { Realtime } from "../services/realtime.js";
import { resolveEffectiveStudent } from "../services/sessions.js";

export const RealtimeApiGroupLive = HttpApiBuilder.group(Contract, "realtime", (handlers) =>
  handlers.handle(
    "events",
    Effect.fnUntraced(function* () {
      const auth = yield* CurrentSession;
      const effective = resolveEffectiveStudent(auth);
      const userId = auth.user.id;
      const listenerIds = effective.isActing ? [userId, effective.studentId] : [userId];
      const encoder = new TextEncoder();

      const { subscribe } = yield* Realtime;
      const encode = (data: object) => encoder.encode(`data: ${JSON.stringify(data)}\n\n`);

      const heartbeat = Stream.fromEffectRepeat(
        Effect.succeed(encoder.encode(":heartbeat\n\n")),
      ).pipe(Stream.schedule(Schedule.spaced("15 seconds")));

      // A change published before the subscription exists is never sent, so the first message asks
      // for every query (the empty key) again. Each connection gets one, after it has subscribed:
      // the response headers can reach the client before that.
      const sseStream = Stream.unwrap(
        Effect.map(subscribe, (subscription) =>
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((msg) => listenerIds.includes(msg.userId)),
            Stream.map(({ event, subject, queryKeys }) => encode({ event, subject, queryKeys })),
            Stream.prepend([encode({ event: "subscribed", queryKeys: [[]] })]),
          ),
        ),
      ).pipe(Stream.merge(heartbeat));

      return HttpServerResponse.fromWeb(
        new Response(sseStream.pipe(Stream.toReadableStream()), {
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          },
        }),
      );
    }),
  ),
);
