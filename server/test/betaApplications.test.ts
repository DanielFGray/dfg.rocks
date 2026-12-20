import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Layer, Schema } from "effect";
import { sql } from "kysely";
import { databaseLayer } from "../databaseLayer.js";
import { ownerDb } from "@danielfgray/stompbox/visitor";
import type { DB } from "../../generated/db.js";
import { BetaApplications } from "../services/betaApplications.js";

const owner = ownerDb<DB>();

const runId = Math.random().toString(36).slice(2, 8);

const application = (email: string, overrides: { website?: string } = {}) => ({
  name: "Dana Teacher",
  email,
  instruments: "drums, guitar",
  student_count: 12,
  current_tools: "a spreadsheet",
  teacher_count: 1,
  ...overrides,
});

const savedRows = (email: string) =>
  owner.all(Schema.Struct({ teacher_count: Schema.Finite, accepted: Schema.Boolean }), (k) =>
    k
      .selectFrom("app_public.beta_applications")
      .select(["teacher_count", "accepted"])
      .where("email", "=", email),
  );

/** The send_email jobs queued for one applicant: each job's template and subject. */
const emailJobsFor = (email: string) =>
  Effect.map(
    owner.one(Schema.Struct({ jobs: Schema.Array(EmailJob) }), (k) =>
      k.selectNoFrom(
        sql<ReadonlyArray<typeof EmailJob.Type>>`(
          select coalesce(jsonb_agg(jsonb_build_object(
                   'template', jobs.payload ->> 'template',
                   'subject', jobs.payload -> 'options' ->> 'subject')), '[]'::jsonb)
            from graphile_worker._private_jobs jobs
            join graphile_worker._private_tasks tasks on tasks.id = jobs.task_id
           where tasks.identifier = 'send_email'
             and jobs.payload -> 'variables' ->> 'email' = ${email}
        )`.as("jobs"),
      ),
    ),
    (row) => row.jobs,
  );

const EmailJob = Schema.Struct({ template: Schema.String, subject: Schema.String });

describe("beta applications", () => {
  it.layer(BetaApplications.layer.pipe(Layer.provideMerge(databaseLayer)))(
    "BetaApplications service",
    (it) => {
      it.effect("saves the application and queues one notification for the operator", () =>
        Effect.gen(function* () {
          const email = `apply_${runId}@example.com`;
          const beta = yield* BetaApplications;
          yield* beta.submitApplication(application(email));
          expect(yield* savedRows(email)).toEqual([{ teacher_count: 1, accepted: false }]);
          const jobs = yield* emailJobsFor(email);
          expect(jobs).toHaveLength(1);
          expect(jobs[0]?.template).toBe("beta_application.mjml");
        }),
      );

      it.effect("a filled honeypot saves nothing and queues nothing", () =>
        Effect.gen(function* () {
          const email = `bot_${runId}@example.com`;
          const beta = yield* BetaApplications;
          const refused = yield* Effect.exit(
            beta.submitApplication(application(email, { website: "https://spam.example" })),
          );
          expect(Exit.isFailure(refused)).toBe(true);
          expect(yield* savedRows(email)).toEqual([]);
          expect(yield* emailJobsFor(email)).toEqual([]);
        }),
      );

      it.effect("counts only accepted applications, and a full beta still saves", () =>
        Effect.gen(function* () {
          const beta = yield* BetaApplications;
          const before = yield* beta.acceptedCount();
          const email = `count_${runId}@example.com`;
          yield* beta.submitApplication(application(email));
          // A new application is not accepted, so the count stays put.
          expect(yield* beta.acceptedCount()).toBe(before);
          yield* owner.one(Schema.Struct({ id: Schema.String }), (k) =>
            k
              .updateTable("app_public.beta_applications")
              .set({ accepted: true })
              .where("email", "=", email)
              .returning("id"),
          );
          expect(yield* beta.acceptedCount()).toBe(before + 1);
        }),
      );
    },
  );
});
