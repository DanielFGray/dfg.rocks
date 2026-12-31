/**
 * `bun run db:seed`: fills an empty, migrated database. `SEED_SCALE` (default 1) sets the volume,
 * `SEED` picks the data, and `SEED_PASSWORD` (default `seed-password`) is every account's password.
 *
 * @entrypoint
 */
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Config, Effect, Layer, Redacted, Schema } from "effect";
import { runnerOn } from "@danielfgray/stompbox/db";
import type { DB } from "../generated/db.js";
import { OwnerPool } from "../server/pools.js";
import { Seeds } from "./seeds.js";

/** The database already has accounts: it is in use, or already seeded. */
class SeedRefused extends Schema.TaggedError<SeedRefused, { readonly brand: unique symbol }>()(
  "SeedRefused",
  {
    message: Schema.String,
  },
) {}

const config = Config.all({
  scale: Config.schema(
    Schema.FiniteFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 100 })),
    "SEED_SCALE",
  ).pipe(Config.withDefault(1)),
  seed: Config.NonEmptyString("SEED").pipe(Config.withDefault("dfg-rocks")),
  password: Config.Redacted("SEED_PASSWORD").pipe(
    Config.withDefault(Redacted.make("seed-password")),
  ),
});

const program = Effect.gen(function* () {
  const options = yield* config;
  const owner = runnerOn<DB, never>(Effect.succeed(yield* OwnerPool));
  const existing = yield* owner.all(Schema.Struct({ id: Schema.String }), (k) =>
    k.selectFrom("app_public.users").select("id").limit(1),
  );
  if (existing.length > 0) {
    return yield* new SeedRefused({
      message: "This database already has accounts. Seed an empty one: `bun run db:reset` first.",
    });
  }
  const written = yield* (yield* Seeds).fill(options);
  yield* Effect.log(
    `Seeded ${written.rows} rows. Log in as admin, teacher, parent_1 or adult_1 (@example.com) with SEED_PASSWORD (default seed-password).`,
  );
});

BunRuntime.runMain(
  program.pipe(
    Effect.provide(
      Layer.mergeAll(Seeds.layer, OwnerPool.layer).pipe(Layer.provide(BunServices.layer)),
    ),
  ),
);
