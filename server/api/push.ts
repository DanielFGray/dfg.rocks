import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { Effect } from "effect";
import { Contract } from "../../shared/httpApi.js";
import { CurrentSession } from "../../shared/api/guards.js";
import { Push } from "../services/push.js";
import { Sessions } from "../services/sessions.js";

// Every call acts on the caller's own session, which the Session guard proved (or, for a focus
// report, the handler looked up), and touches only app_private rows keyed by it, so none runs as
// the visitor.
export const PushApiGroupLive = HttpApiBuilder.group(Contract, "push", (handlers) =>
  handlers
    .handle(
      "pushKey",
      Effect.fnUntraced(function* () {
        return { publicKey: yield* Push.use((push) => push.publicKey()) };
      }),
    )
    .handle(
      "savePushSubscription",
      Effect.fnUntraced(function* ({ payload }) {
        const auth = yield* CurrentSession;
        yield* Push.use((push) => push.saveSubscription(auth.session.id, payload));
        return { success: true as const };
      }),
    )
    .handle(
      "deletePushSubscription",
      Effect.fnUntraced(function* ({ payload }) {
        const auth = yield* CurrentSession;
        yield* Push.use((push) => push.deleteSubscription(auth.session.id, payload.endpoint));
        return { success: true as const };
      }),
    )
    .handle(
      "reportFocus",
      Effect.fnUntraced(function* ({ payload, request }) {
        const session = yield* Sessions.use((service) =>
          service.validateSessionToken(request.cookies.session),
        );
        if (session) yield* Push.use((push) => push.reportFocus(session.session.id, payload));
        return { success: true as const };
      }),
    ),
);
