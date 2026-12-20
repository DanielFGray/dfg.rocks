import { Effect, Config, Context, Layer, Schema } from "effect";
import { sql } from "kysely";
import { makeAddJob } from "../addJob.js";
import type { BetaApplicationPayload } from "../../shared/api/betaApplications.js";
import { OwnerPool } from "../pools.js";
import { runnerOn, toDatabaseError } from "@danielfgray/stompbox/db";
import { visitorDb } from "@danielfgray/stompbox/visitor";
import { NotFound } from "@danielfgray/stompbox/http";
import { Denied } from "../../shared/api/errors.js";
import type { DB } from "../../generated/db.js";

/**
 * The beta application form's rows. Staff reads and accepts run as the visitor: this file's
 * `visitor` queries execute inside the request transaction that `withAuthContext` opens.
 */
const visitor = visitorDb<DB>();

/** Applications to the hosted beta. The public form saves them; staff list and accept them. */
export class BetaApplications extends Context.Service<BetaApplications>()(
  "dfg-rocks/betaApplications",
  {
    make: Effect.gen(function* () {
      // Bound here, as Contact binds its pool, so the methods carry no OwnerPool in their context.
      const pool = yield* OwnerPool;
      const owner = runnerOn<DB, never>(Effect.succeed(pool));
      const addJob = makeAddJob(pool);
      const inOwnerTransaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        pool.withTransaction(effect).pipe(toDatabaseError);
      const adminEmail = yield* Config.NonEmptyString("ADMIN_EMAIL");
      return {
        /**
         * Saves an application and queues the operator's notification email, in one transaction.
         * A filled honeypot field saves nothing. A full beta still saves: the operator decides who
         * gets a spot, so the form never refuses an application.
         */
        submitApplication: Effect.fn("submitApplication")(function* (
          values: typeof BetaApplicationPayload.Type,
        ) {
          if (values.website) {
            yield* Effect.logInfo("Beta application refused: honeypot filled");
            return yield* new Denied({ message: "Invalid submission" });
          }
          yield* inOwnerTransaction(
            Effect.gen(function* () {
              yield* owner.one(Schema.Struct({ id: Schema.String }), (k) =>
                k
                  .insertInto("app_public.beta_applications")
                  .values({
                    name: values.name,
                    email: values.email,
                    instruments: values.instruments,
                    student_count: values.student_count,
                    current_tools: values.current_tools ?? "",
                    teacher_count: values.teacher_count,
                  })
                  .returning("id"),
              );
              yield* addJob("send_email", {
                options: {
                  to: adminEmail,
                  subject: `New beta application: ${values.name}`,
                },
                template: "beta_application.mjml",
                variables: {
                  name: values.name,
                  email: values.email,
                  instruments: values.instruments,
                  studentCount: String(values.student_count),
                  teacherCount:
                    values.teacher_count === 1
                      ? "solo teacher"
                      : `${values.teacher_count} teachers`,
                  currentTools: values.current_tools ?? "",
                },
              });
            }),
          );
        }),
        /** Every application, newest first. Runs as the visitor, so only staff see the rows. */
        listApplications: Effect.fn("listApplications")(function* () {
          return yield* visitor.all(BetaApplicationRow, (k) =>
            k
              .selectFrom("app_public.beta_applications")
              .select([
                "id",
                "name",
                "email",
                "instruments",
                "student_count",
                "current_tools",
                "teacher_count",
                "accepted",
                "created_at",
              ])
              .orderBy("created_at", "desc"),
          );
        }),
        setAccepted: Effect.fn("setAccepted")(function* (id: string, accepted: boolean) {
          const row = yield* visitor.maybe(Schema.Struct({ id: Schema.String }), (k) =>
            k
              .updateTable("app_public.beta_applications")
              .set({ accepted })
              .where("id", "=", id)
              .returning("id"),
          );
          return yield* Effect.fromOption(
            row,
            () => new NotFound({ message: "Beta application not found" }),
          );
        }),
        /**
         * How many applications staff have accepted. Anonymous visitors cannot read the table
         * under row security, so the count runs on the owner pool and returns only the number.
         */
        acceptedCount: Effect.fn("acceptedCount")(function* () {
          const row = yield* owner.one(Schema.Struct({ count: Schema.Finite }), (k) =>
            k
              .selectFrom("app_public.beta_applications")
              .select(sql<number>`count(*)::int`.as("count"))
              .where("accepted", "=", true),
          );
          return row.count;
        }),
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}

/** One row as the visitor reads it. `created_at` is a Date from the driver; the API encodes it. */
const BetaApplicationRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  email: Schema.String,
  instruments: Schema.String,
  student_count: Schema.Finite,
  current_tools: Schema.String,
  teacher_count: Schema.Finite,
  accepted: Schema.Boolean,
  created_at: Schema.Date,
});
