import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ConfigProvider, Effect, Layer, Redacted, Result, Schema } from "effect";
import { describe, expect, it } from "@effect/vitest";
import { OwnerPool } from "../pools.js";
import { Seeds } from "../../seeds/seeds.js";

/** Tables a trigger fills from rows the seed writes. */
const filledByTrigger = ["financial_audit_events", "student_rate_history"];

/** Rolls the seeded rows back, so no other test sees them. */
class Rollback extends Schema.TaggedError<Rollback, { readonly brand: unique symbol }>()(
  "Rollback",
  {},
) {}

const seedsLayer = (uploads: string) =>
  Layer.mergeAll(Seeds.layer, OwnerPool.layer).pipe(
    Layer.provide(NodeServices.layer),
    Layer.provide(
      ConfigProvider.layer(ConfigProvider.fromUnknown({ ...process.env, UPLOADS_DIR: uploads })),
    ),
  );

const uploadsDir = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "seeds-"))),
  (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
);

describe("seeds", () => {
  it.live("fill every table and every enum value the schema has, and queue no jobs", () =>
    Effect.gen(function* () {
      const uploads = yield* uploadsDir;
      yield* Effect.gen(function* () {
        const seeds = yield* Seeds;
        const pool = yield* OwnerPool;
        const options = { scale: 2, seed: "test", password: Redacted.make("password") };

        const { rows } = yield* seeds.generate(options);
        const tables = yield* pool<{ name: string }>`
          select table_name as name from information_schema.tables
           where table_schema = 'app_public' and table_type = 'BASE TABLE'
        `;
        const written = new Set<string>(rows.map((item) => item.table));
        expect(
          tables
            .map((table) => table.name)
            .filter((name) => !filledByTrigger.includes(name))
            .filter((name) => !written.has(`app_public.${name}`)),
        ).toEqual([]);

        const enums = yield* pool<{ table: string; column: string; value: string }>`
          select c.table_name as table, c.column_name as column, e.enumlabel as value
            from information_schema.columns c
            join pg_type t on t.typname = c.udt_name
            join pg_enum e on e.enumtypid = t.oid
           where c.table_schema = 'app_public'
        `;
        const unused = enums.filter(
          ({ table, column, value }) =>
            !filledByTrigger.includes(table) &&
            !rows.some(
              (item) =>
                item.table === `app_public.${table}` &&
                Object.entries(item.values).some(([key, held]) => key === column && held === value),
            ),
        );
        expect(unused).toEqual([]);

        // Writing them proves the database's constraints and triggers accept them.
        const outcome = yield* pool
          .withTransaction(
            Effect.gen(function* () {
              const filled = yield* seeds.fill(options);
              const jobs = yield* pool<{ count: string }>`
                select count(*) as count from graphile_worker.jobs where created_at = now()
              `;
              expect(Number(jobs[0].count)).toBe(0);
              expect(filled.rows).toBe(rows.length);
              return yield* new Rollback();
            }),
          )
          .pipe(Effect.result);
        expect(Result.isFailure(outcome) && outcome.failure).toBeInstanceOf(Rollback);
      }).pipe(Effect.provide(seedsLayer(uploads)));
    }),
  );

  it.live("the command refuses a database that has accounts", () =>
    Effect.gen(function* () {
      const pool = yield* OwnerPool;
      yield* pool`
        select id from app_private.really_create_user('seed_refusal'::citext, null, null, true)
         where not exists (select 1 from app_public.users where username = 'seed_refusal')
      `;
      // It logs the refusal to stdout, which only the rejection carries.
      const output = yield* Effect.promise(() =>
        promisify(execFile)("bun", ["seeds/main.ts"]).then(
          () => "exited 0",
          (error: { stdout: string }) => error.stdout,
        ),
      );
      expect(output).toContain("already has accounts");
      yield* pool`delete from app_public.users where username = 'seed_refusal'`;
    }).pipe(Effect.provide(OwnerPool.layer)),
  );
});
