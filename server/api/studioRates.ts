import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { Effect } from "effect";
import { Contract } from "../../shared/httpApi.js";
import { StudioRates } from "../services/studioRates.js";

export const StudioRatesAdminApiGroupLive = HttpApiBuilder.group(
  Contract,
  "studioRatesAdmin",
  (handlers) =>
    handlers
      .handle(
        "studioRates",
        Effect.fnUntraced(function* () {
          return yield* StudioRates.use((rates) => rates.get());
        }),
      )
      .handle(
        "saveStudioRates",
        Effect.fnUntraced(function* ({ payload }) {
          return yield* StudioRates.use((rates) => rates.save(payload));
        }),
      ),
);
