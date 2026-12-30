import { NotFound } from "@danielfgray/stompbox/http";
import { Effect, Option, Context, Layer } from "effect";
import * as S from "effect/Schema";
import { AccountRole } from "../../shared/schemas.js";
import { TestimonialReminder } from "./testimonialReminder.js";
import { serializeTestimonial } from "../../shared/responseMappers.js";
import type { Testimonial } from "../../shared/schemas.js";
import { visitorDb } from "@danielfgray/stompbox/visitor";
import { OwnerPool } from "../pools.js";
import { runnerOn } from "@danielfgray/stompbox/db";
import type { PublicDB } from "../visitor.js";
import type { DB } from "../../generated/db.js";

/**
 * This file's queries, typed by the generated tables and run on the visitor
 * transaction that `withAuthContext` provides: every method here runs inside
 * one request's transaction, and row security limits what it reads.
 */
const visitor = visitorDb<PublicDB>();

/** Owner queries; row-level security does not limit the owner. */

/** Testimonials: a user's own, the approved ones on the home page, and their approval. */
export class Testimonials extends Context.Service<Testimonials>()("dfg-rocks/testimonials", {
  make: Effect.gen(function* () {
    // The pool is bound here, so the service's methods stay free of
    // OwnerPool in their context: handlers call them where no pool is provided.
    const owner = runnerOn<DB, never>(Effect.succeed(yield* OwnerPool));
    const testimonialReminder = yield* TestimonialReminder;
    return {
      testimonial: Effect.fn("Testimonials.testimonial")(function* (userId: string) {
        const row = yield* visitor.maybe(TestimonialRowColumns, (k) =>
          k
            .selectFrom("app_public.testimonials as t")
            .innerJoin("app_public.users as u", "u.id", "t.user_id")
            .select([
              "t.id",
              "t.user_id",
              "t.body",
              "t.is_approved",
              "t.created_at",
              "t.updated_at",
              "u.username",
              "u.name",
              "u.role",
            ])
            .where("t.user_id", "=", userId)
            .limit(1),
        );
        return Option.getOrNull(row);
      }),
      upsertTestimonial: Effect.fn("Testimonials.upsertTestimonial")(function* (userId: string, body: string) {
        yield* visitor.exec((k) =>
          k
            .insertInto("app_public.testimonials")
            .values({ body })
            .onConflict((oc) =>
              oc.column("user_id").doUpdateSet({
                body,
              }),
            ),
        );
        const row = yield* visitor.maybe(TestimonialRowColumns, (k) =>
          k
            .selectFrom("app_public.testimonials as t")
            .innerJoin("app_public.users as u", "u.id", "t.user_id")
            .select([
              "t.id",
              "t.user_id",
              "t.body",
              "t.is_approved",
              "t.created_at",
              "t.updated_at",
              "u.username",
              "u.name",
              "u.role",
            ])
            .where("t.user_id", "=", userId)
            .limit(1),
        );
        return yield* Option.match(row, {
          // The upsert just ran; a missing row is a defect.
          onNone: () => Effect.die(new Error("Failed to save testimonial")),
          onSome: Effect.succeed,
        });
      }),
      deleteTestimonial: Effect.fn("Testimonials.deleteTestimonial")(function* (userId: string) {
        const row = yield* visitor.maybe(TestimonialIdColumns, (k) =>
          k
            .deleteFrom("app_public.testimonials")
            .where("user_id", "=", userId)
            .returning(["id"]),
        );
        yield* Effect.fromOption(
          row,
          () => new NotFound({ message: "Testimonial not found" }),
        );
        yield* testimonialReminder.scheduleNextReminder(userId);
      }),
      listTestimonials: Effect.fn("Testimonials.listTestimonials")(function* () {
        return yield* visitor.all(TestimonialRowColumns, (k) =>
          k
            .selectFrom("app_public.testimonials as t")
            .innerJoin("app_public.users as u", "u.id", "t.user_id")
            .select([
              "t.id",
              "t.user_id",
              "t.body",
              "t.is_approved",
              "t.created_at",
              "t.updated_at",
              "u.username",
              "u.name",
              "u.role",
            ])
            .where("u.role", "is distinct from", "admin")
            .orderBy("t.is_approved", "asc")
            .orderBy("t.updated_at", "desc"),
        );
      }),
      updateTestimonialApproval: Effect.fn("Testimonials.updateTestimonialApproval")(function* (
        testimonialId: string,
        isApproved: boolean,
      ) {
        const row = yield* visitor.maybe(TestimonialApprovalColumns, (k) =>
          k
            .with("updated", (qb) =>
              qb
                .updateTable("app_public.testimonials")
                .set({ is_approved: isApproved })
                .where("id", "=", testimonialId)
                .returning(["id", "user_id", "is_approved"]),
            )
            .selectFrom("updated")
            .innerJoin("app_public.users as u", "u.id", "updated.user_id")
            .select([
              "updated.id",
              "updated.user_id",
              "updated.is_approved",
              "u.role",
            ]),
        );
        return yield* Effect.fromOption(
          row,
          () => new NotFound({ message: "Testimonial not found" }),
        );
      }),
      homePageData: Effect.fn("Testimonials.homePageData")(function* () {
        const rows = yield* owner.all(TestimonialRowColumns, (k) =>
          k
            .selectFrom("app_public.testimonials as t")
            .innerJoin("app_public.users as u", "u.id", "t.user_id")
            .select([
              "t.id",
              "t.user_id",
              "t.body",
              "t.is_approved",
              "t.created_at",
              "t.updated_at",
              "u.username",
              "u.name",
              "u.role",
            ])
            .where("u.role", "is distinct from", "admin")
            .where("t.is_approved", "=", true)
            .orderBy("t.updated_at", "desc")
            .limit(6),
        );

        return {
          testimonials: rows.map(serializeTestimonial),
        } satisfies HomePageData;
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(TestimonialReminder.layer),
  );
}

const TestimonialRowColumns = S.Struct({
  id: S.String,
  user_id: S.String,
  body: S.String,
  is_approved: S.Boolean,
  created_at: S.Date,
  updated_at: S.Date,
  username: S.String,
  name: S.NullOr(S.String),
  role: AccountRole,
});

const TestimonialIdColumns = S.Struct({
  id: S.String,
});

const TestimonialApprovalColumns = S.Struct({
  id: S.String,
  user_id: S.String,
  is_approved: S.Boolean,
  role: AccountRole,
});

export interface HomePageData {
  readonly testimonials: readonly Testimonial[];
}