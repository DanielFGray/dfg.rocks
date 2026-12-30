import { Context, Effect, Layer, Option } from "effect";
import * as S from "effect/Schema";
import { runnerOn } from "@danielfgray/stompbox/db";
import { visitorDb } from "@danielfgray/stompbox/visitor";
import { sql } from "kysely";
import type { PublicDB } from "../visitor.js";
import type { DB } from "../../generated/db.js";
import { MilesStatus, MileageSettings } from "../../shared/api/homeAddresses.js";
import { makeAddJob } from "../addJob.js";
import { OwnerPool } from "../pools.js";
import { DrivingRoutes } from "./drivingRoutes.js";

const visitor = visitorDb<PublicDB>();

/** The admin_settings key that holds the mileage settings as one object. */
const settingsKey = "mileage_settings";

/** Mileage is not set up until staff enter a home base; the free radius and rate then default to 0. */
const unsetSettings: MileageSettings = {
  home_base_address: "",
  free_radius_miles: 0,
  rate_per_mile_cents: 0,
};

/** The payload of the `home_addresses__miles` job: the student whose miles to compute. */
export const MilesJob = S.Struct({ studentId: S.String.check(S.isUUID()) });

const AddressRow = S.Struct({
  student_id: S.String,
  address: S.String,
  miles_status: MilesStatus,
  round_trip_miles: S.NullOr(S.Finite),
  miles_override: S.NullOr(S.Finite),
  miles: S.NullOr(S.Finite),
});

/** The address row's columns and the miles a booking uses (app_public.home_address_miles). */
const addressColumns = (row: string) =>
  [
    "student_id",
    "address",
    "miles_status",
    "round_trip_miles",
    "miles_override",
    sql<number | null>`app_public.home_address_miles(${sql.ref(row)})`.as("miles"),
  ] as const;

/**
 * Students' home addresses, their driving miles from the studio's home base, and the admin
 * settings that price those miles. Family and staff read and write addresses as the visitor, so
 * row-level security decides who may. The miles job and the settings run as the owner.
 * OpenRouteService runs only in the job, never inside a visitor transaction.
 */
export class HomeAddresses extends Context.Service<HomeAddresses>()("dfg-rocks/homeAddresses", {
  make: Effect.gen(function* () {
    const pool = yield* OwnerPool;
    const owner = runnerOn<DB, never>(Effect.succeed(pool));
    const addJob = makeAddJob(pool);
    const routes = yield* DrivingRoutes;

    const readSettings = Effect.fn("HomeAddresses.readSettings")(function* () {
      const stored = yield* owner.maybe(S.Struct({ value: S.Unknown }), (k) =>
        k.selectFrom("app_private.admin_settings").select("value").where("key", "=", settingsKey),
      );
      // The stored setting is decoded on every read, so a malformed value fails as a SchemaError.
      return yield* Option.match(stored, {
        onNone: () => Effect.succeed(unsetSettings),
        onSome: ({ value }) => S.decodeUnknownEffect(MileageSettings)(value).pipe(Effect.orDie),
      });
    });

    return {
      /** The student's address, or none when they have not saved one or the caller may not see it. */
      get: Effect.fn("HomeAddresses.get")(function* (studentId: string) {
        const row = yield* visitor.maybe(AddressRow, (k) =>
          k
            .selectFrom("app_public.home_addresses")
            .select(addressColumns("home_addresses"))
            .where("student_id", "=", studentId),
        );
        return row;
      }),

      /** Saves the address. A changed address resets its miles, and a trigger queues the miles job. */
      save: Effect.fn("HomeAddresses.save")(function* (studentId: string, address: string) {
        const row = yield* visitor.one(AddressRow, (k) =>
          k
            .insertInto("app_public.home_addresses")
            .values({ student_id: studentId, address })
            .onConflict((oc) => oc.column("student_id").doUpdateSet({ address }))
            .returning(addressColumns("home_addresses")),
        );
        return row;
      }),

      /** Staff's correction of the miles, or null to remove it. Refused for anyone but staff. */
      setMilesOverride: Effect.fn("HomeAddresses.setMilesOverride")(function* (
        studentId: string,
        miles: number | null,
      ) {
        const row = yield* visitor.one(AddressRow, (k) =>
          k
            .selectFrom(
              sql<
                Omit<typeof AddressRow.Encoded, "miles">
              >`app_public.set_home_address_miles(${studentId}::uuid, ${miles}::double precision)`.as(
                "h",
              ),
            )
            .select(addressColumns("h")),
        );
        return row;
      }),

      settings: readSettings,

      /** Saves the settings. A new home base address makes every stored address's miles stale. */
      saveSettings: Effect.fn("HomeAddresses.saveSettings")(function* (settings: MileageSettings) {
        const before = yield* readSettings();
        const value = JSON.stringify(settings);
        yield* owner.exec((k) =>
          k
            .insertInto("app_private.admin_settings")
            .values({ key: settingsKey, value })
            .onConflict((oc) => oc.column("key").doUpdateSet({ value })),
        );
        if (before.home_base_address !== settings.home_base_address) {
          yield* addJob("home_addresses__miles_all", {});
        }
        return settings;
      }),

      /** The job for one student: geocode the address and the home base, then store the round trip. */
      computeMiles: Effect.fn("HomeAddresses.computeMiles")(function* (job: typeof MilesJob.Type) {
        const row = yield* owner.maybe(S.Struct({ address: S.String }), (k) =>
          k
            .selectFrom("app_public.home_addresses")
            .select("address")
            .where("student_id", "=", job.studentId),
        );
        if (Option.isNone(row)) return;
        const { address } = row.value;
        const { home_base_address: homeBase } = yield* readSettings();
        if (homeBase === "") {
          // Saving a home base queues every address again, so there is nothing to retry.
          yield* Effect.logInfo("Miles skipped: no home base address is set", {
            studentId: job.studentId,
          });
          return;
        }
        const homePlace = yield* routes.geocode(homeBase);
        if (Option.isNone(homePlace)) {
          // The home base is wrong, not the student's address: leave the row for the next run.
          yield* Effect.logError("OpenRouteService did not find the home base address");
          return;
        }
        const place = yield* routes.geocode(address);
        const oneWay = yield* Option.match(place, {
          onNone: () => Effect.succeed(Option.none<number>()),
          onSome: (to) => routes.drivingMiles(homePlace.value, to),
        });
        // Miles to a tenth of a mile; staff's override and the bill both use tenths.
        const roundTrip = Option.map(oneWay, (miles) => Math.round(miles * 2 * 10) / 10);
        // The address column is part of the filter: an address saved while this job ran has its own job.
        yield* owner.exec((k) =>
          k
            .updateTable("app_public.home_addresses")
            .set({
              round_trip_miles: Option.getOrNull(roundTrip),
              miles_status: Option.isSome(roundTrip) ? "ready" : "failed",
            })
            .where("student_id", "=", job.studentId)
            .where("address", "=", address),
        );
      }),

      /** The job after a home base change: queues the miles job for every stored address. */
      queueAllMiles: Effect.fn("HomeAddresses.queueAllMiles")(function* () {
        const rows = yield* owner.all(S.Struct({ student_id: S.String }), (k) =>
          k.selectFrom("app_public.home_addresses").select("student_id"),
        );
        yield* Effect.forEach(
          rows,
          (row) => addJob("home_addresses__miles", { studentId: row.student_id }),
          {
            discard: true,
          },
        );
      }),
    };
  }),
}) {
  static readonly layerNoDeps = Layer.effect(this, this.make);
  static readonly layer = this.layerNoDeps.pipe(Layer.provide(DrivingRoutes.layer));
}
