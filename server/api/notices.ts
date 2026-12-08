import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { Effect } from "effect";
import { withAuthContext } from "../visitor.js";
import { Contract } from "../../shared/httpApi.js";
import { CurrentSession } from "../../shared/api/guards.js";
import { Notices } from "../services/notices.js";
import { checkRateLimit } from "../rateLimit.js";

export const NoticesApiGroupLive = HttpApiBuilder.group(Contract, "notices", (handlers) =>
  handlers
    .handle(
      "myNoticeSettings",
      Effect.fnUntraced(function* () {
        const auth = yield* CurrentSession;
        return yield* Notices.use((notices) =>
          notices.mySettings().pipe(withAuthContext(auth.session.id)),
        );
      }),
    )
    .handle(
      "setMyNoticeSetting",
      Effect.fnUntraced(function* ({ payload }) {
        const auth = yield* CurrentSession;
        return yield* Notices.use((notices) =>
          notices.setMySetting(payload).pipe(withAuthContext(auth.session.id)),
        );
      }),
    ),
);

export const NoticesPublicApiGroupLive = HttpApiBuilder.group(
  Contract,
  "noticesPublic",
  (handlers) =>
    handlers.handle(
      "unsubscribe",
      Effect.fnUntraced(function* ({ request, query }) {
        yield* checkRateLimit("unsubscribe", request.headers);
        yield* Notices.use((notices) => notices.unsubscribe(query));
        return { success: true as const };
      }),
    ),
);
