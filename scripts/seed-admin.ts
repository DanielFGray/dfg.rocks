#!/usr/bin/env bun
/**
 * Seed script for production — creates the initial admin user.
 * Usage: bun scripts/seed-admin.ts
 *
 * Reads ADMIN_USERNAME, ADMIN_EMAIL, ADMIN_PASSWORD and optional ADMIN_NAME.
 */
import { Config, Effect, Option, Schema } from "effect";
import * as Redacted from "effect/Redacted";
import { sql } from "kysely";
import { ownerDb } from "@danielfgray/stompbox/visitor";
import { OwnerPool } from "../server/pools.js";
import type { DB } from "../generated/db.js";

/** The seeding queries; row-level security does not limit the owner. */
const owner = ownerDb<DB>();

const IdRow = Schema.Struct({ id: Schema.String });

const seedAdmin = Effect.gen(function* () {
  const username = yield* Config.NonEmptyString("ADMIN_USERNAME");
  const email = yield* Config.NonEmptyString("ADMIN_EMAIL");
  const name = yield* Config.NonEmptyString("ADMIN_NAME").pipe(Config.withDefault("Admin"));
  const password = yield* Config.Redacted("ADMIN_PASSWORD");

  const existing = yield* owner.maybe(
    IdRow,
    (k) => k.selectFrom("app_public.users").select("id").where("username", "=", username),
  );
  if (Option.isSome(existing)) {
    yield* Effect.log(`Admin user '${username}' already exists, skipping.`);
    return;
  }

  // One statement, so a failure leaves no account without its password or role.
  yield* owner.exec((k) =>
    k
      .selectFrom(
        sql<{ id: string }>`
          app_private.really_create_user(
            username => ${username}::citext,
            name => ${name},
            avatar_url => null,
            email_is_verified => true,
            email => ${email}::citext,
            password => ${Redacted.value(password)}
          )
        `.as("u"),
      )
      .select(sql`app_private.admit_user(u.id, 'admin')`.as("admitted")),
  );

  yield* Effect.log(`Created admin user '${username}' (${email})`);
});

Effect.runPromise(
  seedAdmin.pipe(Effect.provide(OwnerPool.layer)),
).catch((e) => {
  console.error("seed-admin failed:", e);
  process.exit(1);
});
