import crypto from "crypto";
import fs from "fs/promises";
import { Clock, Config, Effect, Option, Context, Layer, Redacted, Schema } from "effect";
import { sql, type Kysely, type NotNull } from "kysely";
import type {
  BillingModel,
  AccountRole,
  ContentVisibility,
  LessonStatus,
  LocationType,
} from "../../shared/schemas.js";
import { CalendarFake } from "./googleCalendarFake.js";
import { GoogleIdentityFake } from "./googleIdentityFake.js";
import { studioRatesKey } from "./studioRates.js";
import { checkoutSessionMetadata, checkoutSessionWith } from "./stripeFake.js";
import { planPrices } from "../../shared/pricing.js";
import type { ContactMethod } from "../../shared/contactOptions.js";
import type { SubscriptionPlan } from "../../shared/api/subscriptions.js";
import { extractNotationTracksFromBytes, resolveAssignedTrackIndex } from "./notationService.js";
import { Sessions } from "./sessions.js";
import { Storage } from "./storage.js";
import { OwnerPool } from "../pools.js";
import { runnerOn } from "@danielfgray/stompbox/db";
import type { DB } from "../../generated/db.js";

/** This file's owner queries; the seeding API runs outside any request transaction. */

const IdColumns = Schema.Struct({ id: Schema.String });
// A hold the app opened a Checkout Session for.
const CheckoutHoldRow = Schema.Struct({ id: Schema.String, checkout_session_id: Schema.String });

/** The settings a connected calendar holds, with a token the fake accepts. */
const fakeCalendarSettings = [
  ["gcal_refresh_token", "fake-refresh-token"],
  ["gcal_calendar_id", "primary"],
] as const;

export class Testing extends Context.Service<Testing>()("dfg-rocks/testing", {
  make: Effect.gen(function* () {
    // The pool is bound here, so the service's methods stay free of
    // OwnerPool in their context: handlers call them where no pool is provided.
    const owner = runnerOn<DB, never>(Effect.succeed(yield* OwnerPool));
    const storage = yield* Storage;
    const sessions = yield* Sessions;

    const queries = {
      userIdByUsername: (username: string) =>
        owner.one(IdColumns, (k) =>
          k.selectFrom("app_public.users").select("id").where("username", "=", username),
        ),

      createFamily: (values: { slug: string; name: string }) =>
        owner.one(FamilyColumns, (k) =>
          k.insertInto("app_public.families").values(values).returning(["id", "slug", "name"]),
        ),

      familyIdBySlug: (slug: string) =>
        owner.one(IdColumns, (k) =>
          k.selectFrom("app_public.families").select("id").where("slug", "=", slug),
        ),

      addFamilyMembership: (values: {
        family_id: string;
        user_id: string;
        is_owner?: boolean;
        is_billing_contact?: boolean;
      }) =>
        owner.exec((k) =>
          k
            .insertInto("app_public.family_memberships")
            .values(values)
            .onConflict((oc) => oc.doNothing()),
        ),
    } as const;

    return {
      login: Effect.fn("Testing.login")(function* ({
        username = "test_admin",
        password = "testpassword123",
        role = "admin",
        email = `${username}@test.local`,
        name: _name,
        onboarded = true,
      }: {
        username?: string;
        password?: string;
        /** Null seeds a free member; absent seeds an admin. */
        role?: AccountRole;
        name?: string;
        email?: string;
        /** False leaves the account at first login, so the portal shows onboarding. */
        onboarded?: boolean;
      }) {
        const name = _name ?? username;

        let userId =
          Option.getOrNull(
            yield* owner.maybe(IdColumns, (k) =>
              k.selectFrom("app_public.users").select("id").where("username", "=", username),
            ),
          )?.id ?? null;

        if (!userId) {
          const existingByEmail = yield* owner.maybe(IdColumns, (k) =>
            k
              .selectFrom("app_public.user_emails")
              .innerJoin(
                "app_public.users",
                "app_public.users.id",
                "app_public.user_emails.user_id",
              )
              .select("app_public.users.id")
              .where("app_public.user_emails.email", "=", email)
              .where("app_public.user_emails.is_verified", "=", true),
          );

          if (Option.isSome(existingByEmail)) {
            userId = existingByEmail.value.id;
          } else {
            const created = yield* owner.one(IdColumns, (k) =>
              k
                .selectFrom(
                  sql<{ id: string }>`
                app_private.really_create_user(
                  ${username}::citext,
                  ${name},
                  null,
                  true,
                  ${email}::citext,
                  ${password}
                )
              `.as("u"),
                )
                .select("id"),
            );
            userId = created.id;
          }
        }

        yield* owner.exec((k) =>
          k
            .updateTable("app_public.users")
            .set({
              role,
              onboarded_at: onboarded ? sql<Date>`coalesce(onboarded_at, now())` : null,
            })
            .where("id", "=", userId),
        );

        yield* owner.exec((k) =>
          k
            .updateTable("app_private.user_secrets")
            .set({ password_hash: sql`crypt(${password}, gen_salt('bf'))` })
            .where("user_id", "=", userId),
        );

        const session = yield* sessions.createSession(userId);

        return {
          user: {
            id: userId,
            username,
            email,
            name,
            role,
            is_verified: true,
          } as const,
          token: session.token,
          expiresAt: session.expiresAt,
        };
      }),

      setTestimonialReminder: Effect.fn("Testing.setTestimonialReminder")(function* (values: {
        username: string;
        promptEnabled: boolean;
        nextPromptAt: Date | null;
      }) {
        const user = yield* queries.userIdByUsername(values.username);
        yield* owner.exec((k) =>
          k
            .updateTable("app_private.user_secrets")
            .set({
              testimonial_prompt_enabled: values.promptEnabled,
              testimonial_next_prompt_at: values.nextPromptAt,
            })
            .where("user_id", "=", user.id),
        );
      }),

      seedSubmission: Effect.fn("Testing.seedSubmission")(function* (
        body: Readonly<{
          name: string;
          email: string;
          phone?: string;
          contact_methods?: ReadonlyArray<ContactMethod>;
          spam_reason?: string;
        }>,
      ) {
        const row = yield* owner.one(IdColumns, (k) =>
          k
            .insertInto("app_public.contact_submissions")
            .values({
              name: body.name,
              email: body.email,
              phone: body.phone ?? null,
              contact_methods: [...(body.contact_methods ?? [])],
              instrument: "drums",
              format: "in-person",
              spam_reason: body.spam_reason ?? null,
            })
            .returning("id"),
        );
        return row.id;
      }),

      /**
       * Connects the in-memory calendar (CalendarFake), so booking pages show slots. Only an E2E
       * server has the fake; anywhere else this would overwrite a real calendar connection.
       */
      connectCalendar: Effect.fn("Testing.connectCalendar")(function* () {
        const fake = yield* Effect.serviceOption(CalendarFake);
        if (Option.isNone(fake)) {
          return yield* Effect.die("connect-calendar needs the calendar fake (NODE_ENV=test)");
        }
        yield* fake.value.reset;
        yield* owner.exec((k) =>
          k
            .insertInto("app_private.admin_settings")
            .values(
              fakeCalendarSettings.map(([key, value]) => ({
                key,
                value: JSON.stringify(value),
              })),
            )
            .onConflict((oc) =>
              oc.column("key").doUpdateSet((eb) => ({ value: eb.ref("excluded.value") })),
            ),
        );
      }),

      /**
       * The signed Stripe event that a paid deposit sends for the account's newest booking hold,
       * for the caller to pass to the webhook. Signed with STRIPE_WEBHOOK_SECRET as Stripe signs.
       */
      paidDepositEvent: Effect.fn("Testing.paidDepositEvent")(function* (username: string) {
        const payer = yield* queries.userIdByUsername(username);
        // Only a hold with a Checkout Session can be paid. The event repeats the metadata the app
        // gave that session, as Stripe does, so a session opened without the hold's id confirms
        // nothing.
        const hold = yield* owner.one(CheckoutHoldRow, (k) =>
          k
            .selectFrom("app_public.booking_holds")
            .select(["id", "checkout_session_id"])
            .where("booked_by", "=", payer.id)
            .where("checkout_session_id", "is not", null)
            .$narrowType<{ checkout_session_id: NotNull }>()
            .orderBy("created_at", "desc")
            .limit(1),
        );
        const secret = yield* Config.Redacted("STRIPE_WEBHOOK_SECRET");
        const body = JSON.stringify({
          id: `evt_test_${crypto.randomUUID()}`,
          type: "checkout.session.completed",
          data: {
            object: {
              id: hold.checkout_session_id,
              payment_status: "paid",
              payment_intent: `pi_test_${hold.id}`,
              metadata: checkoutSessionMetadata(hold.checkout_session_id),
            },
          },
        });
        const timestamp = Math.floor((yield* Clock.currentTimeMillis) / 1000);
        const signature = crypto
          .createHmac("sha256", Redacted.value(secret))
          .update(`${timestamp}.${body}`)
          .digest("hex");
        return {
          body: new TextEncoder().encode(body),
          signature: `t=${timestamp},v1=${signature}`,
        };
      }),

      /**
       * The signed Stripe event that records the lifetime pass for the account's newest Checkout
       * Session opened with buyer_id metadata, for the caller to pass to the webhook.
       */
      paidPassEvent: Effect.fn("Testing.paidPassEvent")(function* (username: string) {
        const buyer = yield* queries.userIdByUsername(username);
        const opened = checkoutSessionWith("buyer_id", buyer.id);
        if (opened === undefined) {
          return yield* Effect.die(new Error(`${username} has no lifetime Checkout Session`));
        }
        const secret = yield* Config.Redacted("STRIPE_WEBHOOK_SECRET");
        const body = JSON.stringify({
          id: `evt_test_${crypto.randomUUID()}`,
          type: "checkout.session.completed",
          data: {
            object: {
              id: opened,
              mode: "payment",
              payment_status: "paid",
              payment_intent: `pi_test_${crypto.randomUUID()}`,
              amount_total: planPrices.lifetime.amountCents,
              metadata: checkoutSessionMetadata(opened),
            },
          },
        });
        const timestamp = Math.floor((yield* Clock.currentTimeMillis) / 1000);
        const signature = crypto
          .createHmac("sha256", Redacted.value(secret))
          .update(`${timestamp}.${body}`)
          .digest("hex");
        return {
          body: new TextEncoder().encode(body),
          signature: `t=${timestamp},v1=${signature}`,
        };
      }),

      /**
       * The signed Stripe event that a paid bill payment sends for the account's newest bill whose
       * Checkout Session the fake opened, for the caller to pass to the webhook.
       */
      paidBillEvent: Effect.fn("Testing.paidBillEvent")(function* (
        username: string,
        amountCents: number,
      ) {
        const payer = yield* queries.userIdByUsername(username);
        const bills = yield* owner.all(Schema.Struct({ id: Schema.String }), (k) =>
          k
            .selectFrom("app_public.bills")
            .select("id")
            .where("payer_id", "=", payer.id)
            .orderBy("created_at", "desc"),
        );
        const opened = bills.flatMap((bill) => {
          const session = checkoutSessionWith("bill_id", bill.id);
          return session === undefined ? [] : [{ session }];
        })[0];
        if (opened === undefined) {
          return yield* Effect.die(new Error(`${username} has no bill with a Checkout Session`));
        }
        const secret = yield* Config.Redacted("STRIPE_WEBHOOK_SECRET");
        const body = JSON.stringify({
          id: `evt_test_${crypto.randomUUID()}`,
          type: "checkout.session.completed",
          data: {
            object: {
              id: opened.session,
              payment_status: "paid",
              payment_intent: `pi_test_${crypto.randomUUID()}`,
              amount_total: amountCents,
              metadata: checkoutSessionMetadata(opened.session),
            },
          },
        });
        const timestamp = Math.floor((yield* Clock.currentTimeMillis) / 1000);
        const signature = crypto
          .createHmac("sha256", Redacted.value(secret))
          .update(`${timestamp}.${body}`)
          .digest("hex");
        return {
          body: new TextEncoder().encode(body),
          signature: `t=${timestamp},v1=${signature}`,
        };
      }),

      seedRate: Effect.fn("Testing.seedRate")(function* (values: {
        username: string;
        locationType: LocationType;
        rateCents: number;
        durationMinutes: 30 | 60;
        billingModel: BillingModel;
      }) {
        const student = yield* queries.userIdByUsername(values.username);
        yield* owner.exec((k) =>
          k
            .insertInto("app_public.student_rates")
            .values({
              student_id: student.id,
              rate_cents: values.rateCents,
              lesson_duration_minutes: values.durationMinutes,
              location_type: values.locationType,
              billing_model: values.billingModel,
            })
            .onConflict((conflict) =>
              conflict.columns(["student_id", "location_type"]).doUpdateSet((eb) => ({
                rate_cents: eb.ref("excluded.rate_cents"),
                lesson_duration_minutes: eb.ref("excluded.lesson_duration_minutes"),
                billing_model: eb.ref("excluded.billing_model"),
              })),
            ),
        );
      }),

      clear: Effect.fn("Testing.clear")(function* () {
        // An E2E server starts each test with no calendar connected and no events. Elsewhere the
        // calendar connection is real and stays.
        const calendarFake = yield* Effect.serviceOption(CalendarFake);
        if (Option.isSome(calendarFake)) {
          yield* calendarFake.value.reset;
          yield* owner.exec((k) =>
            k.deleteFrom("app_private.admin_settings").where("key", "like", "gcal\\_%"),
          );
        }
        // Mileage settings belong to no test user, so they would carry into the next test.
        yield* owner.exec((k) =>
          k
            .deleteFrom("app_private.admin_settings")
            .where("key", "in", ["mileage_settings", studioRatesKey]),
        );
        const googleFake = yield* Effect.serviceOption(GoogleIdentityFake);
        if (Option.isSome(googleFake)) yield* googleFake.value.reset;
        // Seeded submissions use a test- email; the public form cannot create one.
        yield* owner.exec((k) =>
          k.deleteFrom("app_public.contact_submissions").where("email", "like", "test-%"),
        );
        const testUsers = yield* owner.all(IdColumns, (k) =>
          k.selectFrom("app_public.users").select("id").where("username", "like", "test_%"),
        );
        const testUserIds = testUsers.map((u) => u.id);

        // A test names its family freely ("parity-family"), so the slug prefix alone would leave
        // the family behind and the next seed-family would hit the unique slug.
        yield* owner.exec((k) =>
          k.deleteFrom("app_public.families").where((eb) =>
            eb.or([
              eb("slug", "like", "test-%"),
              eb(
                "id",
                "in",
                eb
                  .selectFrom("app_public.family_memberships")
                  .select("family_id")
                  .where("user_id", "in", (qb) =>
                    qb
                      .selectFrom("app_public.users")
                      .select("id")
                      .where("username", "like", "test_%"),
                  ),
              ),
            ]),
          ),
        );

        const testMaterialFiles = yield* owner.all(StoredMaterialColumns, (k) =>
          k
            .selectFrom("app_public.materials")
            .select(["id", "storage_backend", "storage_key"])
            .where((eb) => {
              const conditions = [
                eb("storage_key", "like", "test/%"),
                eb("storage_key", "like", "/test/%"),
                eb("storage_key", "like", "/tmp/test-%"),
                eb("title", "like", "Test:%"),
                eb("original_filename", "in", [
                  "Scale-Patterns.pdf",
                  "Moonlight-Sonata.pdf",
                  "Fresh-Upload.pdf",
                ]),
                eb("title", "in", ["Scale Patterns", "Moonlight Sonata", "Fresh Upload"]),
              ];
              if (testUserIds.length > 0) {
                conditions.push(eb("uploaded_by", "in", testUserIds));
              }
              return eb.or(conditions);
            }),
        );

        if (testMaterialFiles.length > 0) {
          yield* owner.exec((k) =>
            k.deleteFrom("app_public.materials").where(
              "id",
              "in",
              testMaterialFiles.map((m) => m.id),
            ),
          );
        }

        // Ledger rows restrict deleting the users they name, so test payers' money goes first.
        if (testUserIds.length > 0) {
          const idsOf = (
            table: "app_public.bills" | "app_public.credits" | "app_public.payments",
          ) =>
            owner
              .all(IdColumns, (k) =>
                k.selectFrom(table).select("id").where("payer_id", "in", testUserIds),
              )
              .pipe(Effect.map((rows) => rows.map((row) => row.id)));
          const bills = yield* idsOf("app_public.bills");
          const credits = yield* idsOf("app_public.credits");
          const payments = yield* idsOf("app_public.payments");
          if (credits.length > 0) {
            yield* owner.exec((k) =>
              k.deleteFrom("app_public.credit_applications").where("credit_id", "in", credits),
            );
            yield* owner.exec((k) =>
              k.deleteFrom("app_public.credit_deposit_spends").where("credit_id", "in", credits),
            );
          }
          if (bills.length > 0) {
            yield* owner.exec((k) =>
              k.deleteFrom("app_public.credit_applications").where("bill_id", "in", bills),
            );
            yield* owner.exec((k) =>
              k.deleteFrom("app_public.bill_adjustments").where("bill_id", "in", bills),
            );
            yield* owner.exec((k) =>
              k.deleteFrom("app_public.payment_allocations").where("bill_id", "in", bills),
            );
          }
          if (payments.length > 0) {
            yield* owner.exec((k) =>
              k.deleteFrom("app_public.refunds").where("payment_id", "in", payments),
            );
          }
          // A trigger refuses to delete a payment, so it is lifted while the test payers' go, and
          // put back whether or not the deletes succeed.
          const alterTrigger = (action: "disable" | "enable") => (k: Kysely<DB>) => ({
            compile: () =>
              sql`alter table app_public.payments ${sql.raw(action)} trigger _billing_payments_immutable`.compile(
                k,
              ),
          });
          yield* owner.exec(alterTrigger("disable"));
          yield* Effect.forEach(
            ["app_public.credits", "app_public.payments", "app_public.bills"] as const,
            (table) => owner.exec((k) => k.deleteFrom(table).where("payer_id", "in", testUserIds)),
            { discard: true },
          ).pipe(Effect.ensuring(owner.exec(alterTrigger("enable")).pipe(Effect.orDie)));
        }
        yield* owner.exec((k) =>
          k.deleteFrom("app_public.users").where("username", "like", "test_%"),
        );
        yield* owner.exec((k) =>
          k.deleteFrom("app_public.courses").where("title", "like", "Test:%"),
        );

        yield* Effect.forEach(
          testMaterialFiles.filter((material) => material.storage_backend === "local"),
          (material) =>
            storage
              .delete({
                storageBackend: material.storage_backend,
                storageKey: material.storage_key,
              })
              .pipe(Effect.ignore),
          { discard: true },
        );
      }),

      seedCourse: Effect.fn("Testing.seedCourse")(function* (
        body: Readonly<{
          title: string;
          instrument: string;
          description?: string;
          modules?: ReadonlyArray<{ title: string; sort_order?: number }>;
        }>,
      ) {
        const course = yield* owner.one(SeededCourseColumns, (k) =>
          k
            .insertInto("app_public.courses")
            .values({
              title: body.title,
              instrument: body.instrument,
              description: body.description ?? "",
            })
            .returning(["id", "title", "instrument", "description"]),
        );

        const mods = body.modules ?? [];
        if (mods.length > 0) {
          yield* owner.exec((k) =>
            k.insertInto("app_public.modules").values(
              mods.map((mod, index) => ({
                course_id: course.id,
                title: mod.title,
                sort_order: mod.sort_order ?? index + 1,
              })),
            ),
          );
        }

        return course.id;
      }),

      seedMaterial: Effect.fn("Testing.seedMaterial")(function* (body: {
        title: string;
        original_filename?: string;
        mime_type?: string;
        file_size?: number;
        visibility?: ContentVisibility;
        source_file_path?: string;
      }) {
        const originalFilename =
          body.original_filename ?? `${body.title.toLowerCase().replace(/\s+/g, "-")}.pdf`;
        const bytes = body.source_file_path
          ? new Uint8Array(
              yield* Effect.tryPromise(() => fs.readFile(body.source_file_path!)).pipe(
                Effect.orDie,
              ),
            )
          : Buffer.from(
              `test-material:${body.title}:${originalFilename}:${crypto.randomUUID()}`,
              "utf8",
            );

        const storage = yield* Storage;
        const location = storage.testingLocation(originalFilename);
        yield* storage.put(location, bytes);

        const notationTracks = body.source_file_path
          ? yield* extractNotationTracksFromBytes(bytes, originalFilename)
          : null;

        const material = yield* owner.one(IdColumns, (k) =>
          k
            .insertInto("app_public.materials")
            .values({
              title: body.title,
              original_filename: originalFilename,
              storage_backend: location.storageBackend,
              storage_key: location.storageKey,
              content_hash: null,
              mime_type: body.mime_type ?? "application/pdf",
              file_size: body.file_size ?? bytes.byteLength,
              visibility: body.visibility ?? "course",
              notation_tracks:
                notationTracks === null ? null : sql`${JSON.stringify(notationTracks)}::jsonb`,
            })
            .returning(["id"]),
        );

        return material.id;
      }),

      assignMaterial: Effect.fn("Testing.assignMaterial")(function* (values: {
        username: string;
        materialTitle: string;
        assignedTrackIndex?: string | null;
      }) {
        const student = yield* queries.userIdByUsername(values.username);
        const material = yield* owner.one(MaterialNotationColumns, (k) =>
          k
            .selectFrom("app_public.materials")
            .select(["id", "notation_tracks"])
            .where("title", "=", values.materialTitle),
        );
        const assignedTrackIndex = yield* resolveAssignedTrackIndex(
          material.notation_tracks,
          values.assignedTrackIndex ? Number(values.assignedTrackIndex) : undefined,
        );

        yield* owner.exec((k) =>
          k
            .insertInto("app_public.student_materials")
            .values({
              student_id: student.id,
              material_id: material.id,
              assigned_track_index: assignedTrackIndex,
            })
            .onConflict((oc) =>
              oc.columns(["student_id", "material_id"]).doUpdateSet({
                assigned_track_index: assignedTrackIndex,
              }),
            ),
        );
        return material.id;
      }),

      enroll: Effect.fn("Testing.enroll")(function* (values: {
        username: string;
        courseTitle: string;
      }) {
        const student = yield* queries.userIdByUsername(values.username);
        const course = yield* owner.one(IdColumns, (k) =>
          k.selectFrom("app_public.courses").select("id").where("title", "=", values.courseTitle),
        );

        yield* owner.exec((k) =>
          k
            .insertInto("app_public.enrollments")
            .values({
              student_id: student.id,
              course_id: course.id,
            })
            .onConflict((oc) => oc.doNothing()),
        );
        return course.id;
      }),

      seedFamily: Effect.fn("Testing.seedFamily")(function* (values: {
        slug?: string | null;
        name?: string | null;
        ownerUsername?: string | null;
      }) {
        const family = yield* queries.createFamily({
          slug: values.slug ?? `test-family-${Date.now()}`,
          name: values.name ?? "Test Family",
        });

        if (values.ownerUsername) {
          const ownerUser = yield* queries.userIdByUsername(values.ownerUsername);
          yield* queries.addFamilyMembership({
            family_id: family.id,
            user_id: ownerUser.id,
            is_owner: true,
            is_billing_contact: true,
          });
        }

        return family.id;
      }),

      seedSubscription: Effect.fn("Testing.seedSubscription")(function* (values: {
        username: string;
        plan: SubscriptionPlan;
        status: string;
        periodEndInDays: number;
        cancelAtPeriodEnd: boolean;
      }) {
        const user = yield* queries.userIdByUsername(values.username);
        const now = yield* Clock.currentTimeMillis;
        yield* owner.exec((k) =>
          k.insertInto("app_public.subscriptions").values({
            payer_id: user.id,
            stripe_customer_id: `cus_e2e_${user.id}`,
            stripe_subscription_id: `sub_${crypto.randomUUID()}`,
            status: values.status,
            // The fake's price for the plan (server/services/stripeFake.ts).
            price_id: `price_e2e_${values.plan}`,
            plan: values.plan,
            current_period_end: new Date(now + values.periodEndInDays * 24 * 60 * 60 * 1000),
            cancel_at_period_end: values.cancelAtPeriodEnd,
            stripe_event_created: new Date(now),
          }),
        );
      }),

      /** A bill owed by this user, as the owner role writes it. */
      seedBill: Effect.fn("Testing.seedBill")(function* (values: {
        username: string;
        totalCents: number;
      }) {
        const user = yield* queries.userIdByUsername(values.username);
        const today = new Date().toISOString().slice(0, 10);
        yield* owner.exec((k) =>
          k.insertInto("app_public.bills").values({
            payer_id: user.id,
            bill_number: sql<number>`app_public.next_bill_number()`,
            billing_period_start: today,
            billing_period_end: today,
            subtotal_cents: values.totalCents,
            total_cents: values.totalCents,
            status: "issued",
            issued_at: sql<Date>`now()`,
          }),
        );
      }),

      /** Account credit for a payer who pays their own bills. */
      seedCredit: Effect.fn("Testing.seedCredit")(function* (values: {
        username: string;
        amountCents: number;
      }) {
        const user = yield* queries.userIdByUsername(values.username);
        yield* owner.exec((k) =>
          k.insertInto("app_public.credits").values({
            payer_id: user.id,
            student_id: user.id,
            amount_cents: values.amountCents,
            reason: "Seeded credit",
            created_by: user.id,
          }),
        );
      }),

      seedFamilyMembership: Effect.fn("Testing.seedFamilyMembership")(function* (values: {
        username: string;
        familySlug: string;
        isOwner: boolean;
        isBillingContact: boolean;
      }) {
        const user = yield* queries.userIdByUsername(values.username);
        const family = yield* queries.familyIdBySlug(values.familySlug);

        yield* queries.addFamilyMembership({
          family_id: family.id,
          user_id: user.id,
          is_owner: values.isOwner,
          is_billing_contact: values.isBillingContact,
        });
      }),

      seedInvitation: Effect.fn("Testing.seedInvitation")(function* (values: {
        email: string;
        familySlug?: string | null;
        invitedRole?: string;
        expiresAt?: Date;
      }) {
        let familyId: string;

        if (values.familySlug) {
          const family = yield* queries.familyIdBySlug(values.familySlug);
          familyId = family.id;
        } else {
          const family = yield* queries.createFamily({
            slug: `test-family-${Date.now()}`,
            name: "Test Family",
          });
          familyId = family.id;

          const admin = yield* owner.one(IdColumns, (k) =>
            k
              .selectFrom("app_public.users")
              .select("id")
              .where((eb) => eb.or([eb("username", "=", "test_admin"), eb("role", "=", "admin")]))
              .orderBy(sql`case when username = 'test_admin' then 0 else 1 end`)
              .limit(1),
          );

          yield* queries.addFamilyMembership({
            family_id: familyId,
            user_id: admin.id,
            is_owner: true,
            is_billing_contact: false,
          });
        }

        const code = crypto.randomBytes(7).toString("hex");
        const invitation = yield* owner.one(IdColumns, (k) =>
          k
            .insertInto("app_public.family_invitations")
            .values({
              family_id: familyId,
              email: values.email,
              code,
              invited_role: values.invitedRole ?? "parent",
              ...(values.expiresAt ? { expires_at: values.expiresAt } : {}),
            })
            .returning(["id"]),
        );

        return { invitationId: invitation.id, code };
      }),

      seedDeleteAccount: Effect.fn("Testing.seedDeleteAccount")(function* (username: string) {
        const user = yield* queries.userIdByUsername(username);
        const token = crypto.randomBytes(7).toString("hex");
        yield* owner.exec((k) =>
          k
            .updateTable("app_private.user_secrets")
            .set({
              delete_account_token: token,
              delete_account_token_generated: new Date(),
            })
            .where("user_id", "=", user.id),
        );
        return token;
      }),

      /** Requests a magic link to the user's verified address, as the login page does. */
      seedMagicLink: Effect.fn("Testing.seedMagicLink")(function* (username: string) {
        const address = yield* owner.one(VerifiedAddressColumns, (k) =>
          k
            .selectFrom("app_public.user_emails as email")
            .innerJoin("app_public.users as user", "user.id", "email.user_id")
            .select(["email.email", "user.id"])
            .where("user.username", "=", username)
            .where("email.is_verified", "=", true)
            .orderBy("email.is_primary", "desc")
            .limit(1),
        );
        yield* owner.exec((k) =>
          k.selectNoFrom(
            sql`app_private.generate_magic_link(${address.email}::citext)`.as(
              "generate_magic_link",
            ),
          ),
        );
        const secrets = yield* owner.one(MagicLinkColumns, (k) =>
          k
            .selectFrom("app_private.user_secrets")
            .select("magic_link_token")
            .where("user_id", "=", address.id)
            .$narrowType<{ magic_link_token: string }>(),
        );
        return secrets.magic_link_token;
      }),

      /** The link the invitation email to this address carries, as the worker would build it. */
      invitationLink: Effect.fn("Testing.invitationLink")(function* (email: string) {
        const row = yield* owner.one(InvitationLinkColumns, (k) =>
          k
            .selectFrom("app_public.family_invitations as invitation")
            .innerJoin("app_public.user_emails as address", "address.user_id", "invitation.user_id")
            .innerJoin(
              "app_private.user_email_secrets as secret",
              "secret.user_email_id",
              "address.id",
            )
            .select(["invitation.id", "secret.verification_token as token"])
            .where("invitation.family_id", "is", null)
            .where("address.email", "=", sql<string>`${email}::citext`)
            .where("secret.verification_token", "is not", null),
        );
        return { id: row.id, token: row.token ?? "" };
      }),

      /** Moves the account invitation to this address one minute past its expiry. */
      expireInvitation: Effect.fn("Testing.expireInvitation")(function* (email: string) {
        yield* owner.exec((k) =>
          k
            .updateTable("app_public.family_invitations")
            .set({ expires_at: sql<Date>`now() - interval '1 minute'` })
            .where("family_id", "is", null)
            .where("user_id", "in", (eb) =>
              eb
                .selectFrom("app_public.user_emails")
                .select("user_id")
                .where("email", "=", sql<string>`${email}::citext`),
            ),
        );
      }),

      seedMessage: Effect.fn("Testing.seedMessage")(function* (values: {
        senderUsername: string;
        recipientUsername: string;
        body: string;
      }) {
        const sender = yield* queries.userIdByUsername(values.senderUsername);
        const recipient = yield* queries.userIdByUsername(values.recipientUsername);
        yield* owner.exec((k) =>
          k.insertInto("app_public.messages").values({
            sender_id: sender.id,
            recipient_id: recipient.id,
            body: values.body,
          }),
        );
      }),

      seedLesson: Effect.fn("Testing.seedLesson")(function* (values: {
        username: string;
        scheduledAt?: string | null;
        durationMinutes: number;
        locationType: LocationType;
        status: LessonStatus;
      }) {
        const student = yield* queries.userIdByUsername(values.username);
        yield* owner.exec((k) =>
          k
            .insertInto("app_public.student_rates")
            .values({
              student_id: student.id,
              rate_cents: values.durationMinutes === 30 ? 5000 : 10000,
              lesson_duration_minutes: values.durationMinutes === 30 ? 30 : 60,
              location_type: values.locationType,
              billing_model: "single_booking",
            })
            .onConflict((conflict) =>
              conflict.columns(["student_id", "location_type"]).doNothing(),
            ),
        );
        yield* owner.exec((k) =>
          k.insertInto("app_public.lessons").values({
            student_id: student.id,
            scheduled_at: new Date(
              values.scheduledAt ?? new Date(Date.now() + 86400000).toISOString(),
            ),
            duration_minutes: values.durationMinutes,
            location_type: values.locationType,
            status: values.status,
          }),
        );
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(Storage.layer, Sessions.layer)),
  );
}

const FamilyColumns = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  name: Schema.String,
});

const StoredMaterialColumns = Schema.Struct({
  id: Schema.String,
  storage_backend: Schema.String,
  storage_key: Schema.String,
});

const SeededCourseColumns = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  instrument: Schema.String,
  description: Schema.String,
});

const MaterialNotationColumns = Schema.Struct({
  id: Schema.String,
  notation_tracks: Schema.Unknown,
});

const VerifiedAddressColumns = Schema.Struct({ id: Schema.String, email: Schema.String });

const MagicLinkColumns = Schema.Struct({ magic_link_token: Schema.String });

const InvitationLinkColumns = Schema.Struct({
  id: Schema.String,
  token: Schema.NullOr(Schema.String),
});
