import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { Effect } from "effect";
import { withAuthContext } from "../visitor.js";
import { Contract } from "../../shared/httpApi.js";
import { CurrentSession } from "../../shared/api/guards.js";
import { BetaApplications } from "../services/betaApplications.js";
import { checkRateLimit } from "../rateLimit.js";

export const BetaApplicationsApiGroupLive = HttpApiBuilder.group(
  Contract,
  "betaApplications",
  (handlers) =>
    handlers
      .handle(
        "submit",
        Effect.fnUntraced(function* ({ request, payload }) {
          yield* checkRateLimit("beta-application", request.headers);
          yield* BetaApplications.use((service) => service.submitApplication(payload));
          return { success: true as const };
        }),
      )
      .handle(
        "status",
        Effect.fnUntraced(function* () {
          const accepted = yield* BetaApplications.use((service) => service.acceptedCount());
          return { accepted };
        }),
      ),
);

export const BetaApplicationsAdminApiGroupLive = HttpApiBuilder.group(
  Contract,
  "betaApplicationsAdmin",
  (handlers) =>
    handlers
      .handle(
        "list",
        Effect.fnUntraced(function* () {
          const auth = yield* CurrentSession;
          return yield* BetaApplications.use((service) =>
            service.listApplications().pipe(withAuthContext(auth.session.id)),
          );
        }),
      )
      .handle(
        "setAccepted",
        Effect.fnUntraced(function* ({ params, payload }) {
          const auth = yield* CurrentSession;
          yield* BetaApplications.use((service) =>
            service.setAccepted(params.id, payload.accepted).pipe(withAuthContext(auth.session.id)),
          );
          return { success: true as const };
        }),
      ),
);
