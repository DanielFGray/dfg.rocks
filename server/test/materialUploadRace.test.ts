import { expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer, Schema } from "effect";
import { applicationLayer } from "../runtime.js";
import { Worker } from "../../worker/worker.js";
import pg from "pg";
import { sql } from "kysely";
import { ownerDb } from "@danielfgray/stompbox/visitor";
import type { DB } from "../../generated/db.js";
import { handleApiRequest } from "./apiHandler.js";
import { Sessions } from "../services/sessions.js";
import { Storage } from "../services/storage.js";

const owner = ownerDb<DB>();

// The application's services, with no job runner, as the API test bridge provides them.
const testServices = applicationLayer.pipe(
  Layer.provideMerge(Layer.succeed(Worker, { isRunning: Effect.succeed(true) })),
);
const IdRow = Schema.Struct({ id: Schema.String });
const MaterialIdRow = Schema.Struct({ id: Schema.String });

/**
 * Polls until another session waits for a transaction to finish, or dies after the attempts run
 * out. pg_locks lists every session's waits to any role; pg_stat_activity hides them.
 */
const untilInsertWaits = (pool: pg.Pool, attempts: number): Effect.Effect<void> =>
  Effect.gen(function* () {
    const waiting = yield* Effect.promise(() =>
      pool.query(`select 1 from pg_locks where not granted and locktype = 'transactionid'`),
    );
    if (waiting.rowCount) return;
    if (attempts <= 0) return yield* Effect.die(new Error("The upload never waited on the held row"));
    // A real pause: the test clock is frozen, so Effect.sleep would never return.
    yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 25)));
    return yield* untilInsertWaits(pool, attempts - 1);
  });

it.layer(testServices)("material upload against a concurrent insert", (test) => {
  test.effect("answers with the material that committed first, not a server fault", () =>
    Effect.gen(function* () {
      const runId = Math.random().toString(36).slice(2, 8);
      const admin = yield* owner.one(
        IdRow,
        (k) =>
          k
            .selectFrom(
              sql<{ id: string }>`
                app_private.really_create_user(
                  ${`race_admin_${runId}`}::citext,
                  'Race Admin',
                  null,
                  true,
                  ${`race_admin_${runId}@test.dfg.rocks`}::citext,
                  'race-password'
                )`.as("u"),
            )
            .select("id"),
      );
      yield* owner.exec((k) =>
        k.updateTable("app_public.users").set({ role: "admin" }).where("id", "=", admin.id),
      );
      const sessions = yield* Sessions;
      const { token } = yield* sessions.createSession(admin.id);

      const bytes = Buffer.from(`%PDF-1.4\n% upload race ${runId}\n`);
      const contentHash = Storage.hashBytes(bytes);
      const location = yield* Storage.use((storage) =>
        Effect.succeed(storage.materialLocation(contentHash)),
      );

      // A second connection inserts the same bytes and holds the transaction open, so the upload's
      // insert waits on the row until the holder commits.
      const pool = yield* Effect.acquireRelease(
        Effect.sync(() => new pg.Pool({ connectionString: process.env.DATABASE_URL })),
        (pool) => Effect.promise(() => pool.end()),
      );
      const holder = yield* Effect.acquireRelease(
        Effect.promise(() => pool.connect()),
        (client) => Effect.sync(() => client.release()),
      );
      yield* Effect.promise(() => holder.query("begin"));
      const held = yield* Effect.promise(() =>
        holder.query(
          `insert into app_public.materials
             (title, original_filename, storage_backend, storage_key, content_hash, mime_type, file_size, visibility, uploaded_by)
           values ('Held Title', 'held.pdf', $1, $2, $3, 'application/pdf', $4, 'global', $5)
           returning id`,
          [location.storageBackend, location.storageKey, contentHash, bytes.byteLength, admin.id],
        ),
      );
      const heldRow = yield* Schema.decodeUnknownEffect(MaterialIdRow)(held.rows[0]);

      const formData = new FormData();
      formData.append("file", new File([bytes], "race.pdf", { type: "application/pdf" }));
      formData.append("title", "Race Title");
      formData.append("visibility", "global");
      const upload = yield* Effect.forkChild(
        Effect.promise(() =>
          handleApiRequest(
            new Request("http://dfg.test/api/admin/materials/upload", {
              method: "POST",
              body: formData,
              headers: { cookie: `session=${token}`, "x-requested-with": "dfg" },
            }),
          ),
        ),
      );

      yield* untilInsertWaits(pool, 400);
      yield* Effect.promise(() => holder.query("commit"));
      const response = yield* Fiber.join(upload);

      expect(response.status).toBe(200);
      const body = yield* Effect.promise(() => response.json());
      expect(body).toMatchObject({ id: heldRow.id, title: "Held Title" });
    }).pipe(Effect.scoped),
  );
});
