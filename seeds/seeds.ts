/** Fills a migrated database with a made-up studio. */
import { Context, Effect, Layer, Random, Redacted } from "effect";
import { sql } from "kysely";
import { runnerOn, toDatabaseError } from "@danielfgray/stompbox/db";
import type { DB } from "../generated/db.js";
import { OwnerPool } from "../server/pools.js";
import { Storage } from "../server/services/storage.js";
import { households } from "./households.js";
import { studioCalendar, tableOrder } from "./kit.js";
import { studio } from "./studio.js";

export interface SeedOptions {
  /** Units of the studio: households, students and courses grow with it. */
  readonly scale: number;
  /** The same text gives the same data, moved to today's dates. */
  readonly seed: string;
  /** Every seeded account that has a password has this one. */
  readonly password: Redacted.Redacted;
}

export class Seeds extends Context.Service<Seeds>()("dfg-rocks/seeds", {
  make: Effect.gen(function* () {
    const pool = yield* OwnerPool;
    const owner = runnerOn<DB, never>(Effect.succeed(pool));
    const storage = yield* Storage;

    /** The rows, with their files already stored. */
    const generate = Effect.fn("Seeds.generate")(function* ({
      scale,
      seed,
    }: Pick<SeedOptions, "scale" | "seed">) {
      return yield* Effect.gen(function* () {
        const calendar = yield* studioCalendar;
        const base = yield* studio(scale, calendar);
        const homes = (yield* Effect.forEach(
          Array.from({ length: scale }, (_, index) => index + 1),
          (unit) => households({ unit, calendar, studio: base }),
        )).flat();
        return {
          rows: [...base.rows, ...homes.flatMap((home) => home.rows)],
          passwordUserIds: [
            ...base.passwordUserIds,
            ...homes.flatMap((home) => home.passwordUserIds),
          ],
        };
      }).pipe(Random.withSeed(seed), Effect.provideService(Storage, storage));
    });

    return {
      generate,
      /**
       * Writes everything in one transaction. The jobs the triggers queue are dropped before it
       * commits, so no seeded account is ever sent mail and no calendar hears of a seeded lesson.
       */
      fill: Effect.fn("Seeds.fill")(
        function* (options: SeedOptions) {
          const { rows, passwordUserIds } = yield* generate(options);
          yield* Effect.forEach(
            tableOrder,
            (table) =>
              Effect.forEach(
                rows.filter((item) => item.table === table),
                (item) => owner.exec(item.insert),
                { discard: true },
              ),
            { discard: true },
          );
          yield* owner.exec((k) =>
            k
              .updateTable("app_private.user_secrets")
              .set({
                password_hash: sql`crypt(${Redacted.value(options.password)}, gen_salt('bf'))`,
              })
              .where("user_id", "in", passwordUserIds),
          );
          // A job's created_at is its transaction's now(), so this takes only the seed's own.
          yield* pool`
            select count(*) from graphile_worker.complete_jobs(
              array(select id from graphile_worker.jobs where created_at = now())
            )
          `;
          return { rows: rows.length, accounts: passwordUserIds.length };
        },
        (effect) => pool.withTransaction(effect).pipe(toDatabaseError),
      ),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(OwnerPool.layer, Storage.layer)),
  );
}
