import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { Effect, Option } from "effect";
import { withAuthContext } from "../visitor.js";
import { Contract } from "../../shared/httpApi.js";
import { CurrentSession } from "../../shared/api/guards.js";
import { HomeAddresses } from "../services/homeAddresses.js";

export const HomeAddressesApiGroupLive = HttpApiBuilder.group(
  Contract,
  "homeAddresses",
  (handlers) =>
    handlers
      .handle(
        "homeAddress",
        Effect.fnUntraced(function* ({ params }) {
          const auth = yield* CurrentSession;
          const address = yield* HomeAddresses.use((homeAddresses) =>
            homeAddresses.get(params.studentId).pipe(withAuthContext(auth.session.id)),
          );
          return Option.getOrNull(address);
        }),
      )
      .handle(
        "saveHomeAddress",
        Effect.fnUntraced(function* ({ params, payload }) {
          const auth = yield* CurrentSession;
          return yield* HomeAddresses.use((homeAddresses) =>
            homeAddresses
              .save(params.studentId, payload.address)
              .pipe(withAuthContext(auth.session.id)),
          );
        }),
      ),
);

export const HomeAddressesStaffApiGroupLive = HttpApiBuilder.group(
  Contract,
  "homeAddressesStaff",
  (handlers) =>
    handlers.handle(
      "setHomeAddressMiles",
      Effect.fnUntraced(function* ({ params, payload }) {
        const auth = yield* CurrentSession;
        return yield* HomeAddresses.use((homeAddresses) =>
          homeAddresses
            .setMilesOverride(params.studentId, payload.miles)
            .pipe(withAuthContext(auth.session.id)),
        );
      }),
    ),
);

export const MileageSettingsAdminApiGroupLive = HttpApiBuilder.group(
  Contract,
  "mileageSettingsAdmin",
  (handlers) =>
    handlers
      .handle(
        "mileageSettings",
        Effect.fnUntraced(function* () {
          return yield* HomeAddresses.use((homeAddresses) => homeAddresses.settings());
        }),
      )
      .handle(
        "saveMileageSettings",
        Effect.fnUntraced(function* ({ payload }) {
          return yield* HomeAddresses.use((homeAddresses) => homeAddresses.saveSettings(payload));
        }),
      ),
);
