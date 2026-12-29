/**
 * Testing API -- server-side test helpers for E2E tests.
 * Enabled outside production so local development can use the helpers too.
 */
import * as HttpApi from "effect/http-api/HttpApi";
import { StudioRates as StudioRatesPayload } from "../../shared/api/studioRates.js";
import { StudioRates } from "../services/studioRates.js";
import { GoogleIdentityFake } from "../services/googleIdentityFake.js";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Config, Effect, Layer, Schema as S, Option } from "effect";
import { ContactMethod } from "../../shared/contactOptions.js";
import { SubscriptionPlan } from "../../shared/api/subscriptions.js";
import { Testing } from "../services/testing.js";
import { StripeWebhook } from "../services/stripeWebhook.js";
import { HomeAddresses } from "../services/homeAddresses.js";
import { MileageSettings } from "../../shared/api/homeAddresses.js";
import {
  BillingModel,
  BooleanFromString,
  ContentVisibility,
  FamilyInviteRole,
  LessonStatus,
  LocationType,
} from "../../shared/schemas.js";
import { setSessionCookie } from "./raw.js";
import { FailureBoundary, failureBoundaryErrors } from "../../shared/api/failureBoundary.js";
import { toHttpError } from "../dbErrors.js";
import { FailureBoundaryLayer } from "@danielfgray/stompbox/http/server";

const TestingLoginQuery = S.Struct({
  username: S.optional(S.String),
  password: S.optional(S.String),
  role: S.optional(
    // "null" seeds a free member; a query string carries no null.
    S.Literals(["admin", "teacher", "student", "parent", "null"]),
  ),
  name: S.optional(S.String),
  email: S.optional(S.String),
  onboarded: S.optional(BooleanFromString),
});

const TestingTestimonialReminderQuery = S.Struct({
  username: S.String,
  prompt_enabled: S.optional(BooleanFromString),
  next_prompt_at: S.optional(S.String),
});

const SeedSubmissionPayload = S.Struct({
  name: S.String,
  email: S.String,
  phone: S.optional(S.String),
  contact_methods: S.optional(S.Array(ContactMethod)),
  spam_reason: S.optional(S.String),
});

const SeedCoursePayload = S.Struct({
  title: S.String,
  instrument: S.String,
  description: S.optional(S.String),
  modules: S.optional(
    S.Array(
      S.Struct({
        title: S.String,
        sort_order: S.optional(S.Finite),
      }),
    ),
  ),
});

const SeedMaterialPayload = S.Struct({
  title: S.String,
  original_filename: S.optional(S.String),
  mime_type: S.optional(S.String),
  file_size: S.optional(S.Finite),
  visibility: S.optional(ContentVisibility),
  source_file_path: S.optional(S.String),
});

const TestingAssignMaterialQuery = S.Struct({
  username: S.String,
  material_title: S.String,
  assigned_track_index: S.optional(S.String),
});

const TestingEnrollQuery = S.Struct({
  username: S.String,
  course_title: S.String,
});

const TestingSeedFamilyQuery = S.Struct({
  slug: S.optional(S.String),
  name: S.optional(S.String),
  owner_username: S.optional(S.String),
});

const TestingSeedFamilyMembershipQuery = S.Struct({
  username: S.String,
  family_slug: S.String,
  is_owner: S.optional(BooleanFromString),
  is_billing_contact: S.optional(BooleanFromString),
});

const TestingSeedSubscriptionQuery = S.Struct({
  username: S.String,
  plan: SubscriptionPlan,
  status: S.optional(S.String),
  period_end_days: S.optional(S.FiniteFromString),
  cancel_at_period_end: S.optional(BooleanFromString),
});

const TestingSeedBillQuery = S.Struct({
  username: S.String,
  total_cents: S.FiniteFromString,
});

const TestingSeedCreditQuery = S.Struct({
  username: S.String,
  amount_cents: S.FiniteFromString,
});

const TestingPayBillQuery = S.Struct({
  username: S.String,
  amount_cents: S.FiniteFromString,
});

const TestingSeedInvitationQuery = S.Struct({
  email: S.String,
  family_slug: S.optional(S.String),
  invited_role: S.optional(FamilyInviteRole),
  expires_at: S.optional(S.String),
});

const TestingSeedDeleteAccountQuery = S.Struct({
  username: S.String,
});

const TestingMagicLinkQuery = S.Struct({
  username: S.String,
});

const TestingInvitationLinkQuery = S.Struct({
  email: S.String,
});

const SeedMessagePayload = S.Struct({
  sender_username: S.String,
  recipient_username: S.String,
  body: S.String,
});

const TestingSeedLessonQuery = S.Struct({
  username: S.String,
  scheduled_at: S.optional(S.String),
  duration_minutes: S.optional(S.FiniteFromString),
  location_type: S.optional(LocationType),
  status: S.optional(LessonStatus),
});

const TestingSeedRateQuery = S.Struct({
  username: S.String,
  location_type: LocationType,
  rate_cents: S.FiniteFromString,
  duration_minutes: S.optional(S.Literals(["30", "60"])),
  billing_model: S.optional(BillingModel),
});

export const testingGroup = HttpApiGroup.make("testing")
  .add(
    HttpApiEndpoint.get("login", "/testing/login", {
      query: TestingLoginQuery,
    }),
  )
  .add(
    HttpApiEndpoint.get("testimonialReminder", "/testing/testimonial-reminder", {
      query: TestingTestimonialReminderQuery,
    }),
  )
  .add(HttpApiEndpoint.get("clear", "/testing/clear", {}))
  .add(
    HttpApiEndpoint.post("seedSubmission", "/testing/seed-submission", {
      payload: SeedSubmissionPayload,
    }),
  )
  .add(
    HttpApiEndpoint.post("seedCourse", "/testing/seed-course", {
      payload: SeedCoursePayload,
    }),
  )
  .add(
    HttpApiEndpoint.post("seedMaterial", "/testing/seed-material", {
      payload: SeedMaterialPayload,
    }),
  )
  .add(
    HttpApiEndpoint.get("assignMaterial", "/testing/assign-material", {
      query: TestingAssignMaterialQuery,
    }),
  )
  .add(
    HttpApiEndpoint.get("enroll", "/testing/enroll", {
      query: TestingEnrollQuery,
    }),
  )
  .add(
    HttpApiEndpoint.get("seedFamily", "/testing/seed-family", {
      query: TestingSeedFamilyQuery,
    }),
  )
  .add(
    HttpApiEndpoint.get("seedFamilyMembership", "/testing/seed-family-membership", {
      query: TestingSeedFamilyMembershipQuery,
    }),
  )
  .add(
    HttpApiEndpoint.get("seedSubscription", "/testing/seed-subscription", {
      query: TestingSeedSubscriptionQuery,
    }),
  )
  .add(
    HttpApiEndpoint.get("seedBill", "/testing/seed-bill", {
      query: TestingSeedBillQuery,
    }),
  )
  .add(
    HttpApiEndpoint.post("seedMileageSettings", "/testing/seed-mileage-settings", {
      payload: MileageSettings,
    }),
  )
  .add(
    HttpApiEndpoint.get("seedCredit", "/testing/seed-credit", {
      query: TestingSeedCreditQuery,
    }),
  )
  .add(
    HttpApiEndpoint.get("seedInvitation", "/testing/seed-invitation", {
      query: TestingSeedInvitationQuery,
    }),
  )
  .add(
    HttpApiEndpoint.get("seedDeleteAccount", "/testing/seed-delete-account", {
      query: TestingSeedDeleteAccountQuery,
    }),
  )
  .add(
    HttpApiEndpoint.get("magicLink", "/testing/magic-link", {
      query: TestingMagicLinkQuery,
    }),
  )
  .add(
    HttpApiEndpoint.get("invitationLink", "/testing/invitation-link", {
      query: TestingInvitationLinkQuery,
    }),
  )
  .add(
    HttpApiEndpoint.get("expireInvitation", "/testing/expire-invitation", {
      query: TestingInvitationLinkQuery,
    }),
  )
  .add(
    HttpApiEndpoint.post("seedMessage", "/testing/seed-message", {
      payload: SeedMessagePayload,
    }),
  )
  .add(
    HttpApiEndpoint.get("seedLesson", "/testing/seed-lesson", {
      query: TestingSeedLessonQuery,
    }),
  )
  .add(HttpApiEndpoint.get("connectCalendar", "/testing/connect-calendar", {}))
  .add(
    HttpApiEndpoint.get("signInAsGoogle", "/testing/sign-in-as-google", {
      query: S.Struct({
        email: S.String,
        name: S.String,
        email_verified: S.optional(BooleanFromString),
      }),
    }),
  )
  .add(
    HttpApiEndpoint.post("seedStudioRates", "/testing/seed-studio-rates", {
      payload: StudioRatesPayload,
    }),
  )
  .add(
    HttpApiEndpoint.get("payBookingDeposit", "/testing/pay-booking-deposit", {
      query: S.Struct({ username: S.String }),
    }),
  )
  .add(
    HttpApiEndpoint.get("payBill", "/testing/pay-bill", {
      query: TestingPayBillQuery,
    }),
  )
  .add(
    HttpApiEndpoint.get("payLifetimePass", "/testing/pay-lifetime-pass", {
      query: S.Struct({ username: S.String }),
    }),
  )
  .add(
    HttpApiEndpoint.get("seedRate", "/testing/seed-rate", {
      query: TestingSeedRateQuery,
    }),
  )
  .prefix("/api");

const testingApi = HttpApi.make("dfg").add(testingGroup).middleware(FailureBoundary);

/** The testing API as its own router layer. app.ts imports this module only outside production. */

export class TestingApiInProductionError extends S.TaggedError<
  TestingApiInProductionError,
  { readonly brand: unique symbol }
>()("TestingApiInProductionError", {}) {}

/**
 * The testing handlers' own refusals answer as the boundary declares them; anything else (a missing
 * row, a failed config read) is a defect for the logs, which the boundary answers as a 500.
 */
const boundaryAnswer = S.Union(failureBoundaryErrors);
const dieUnexpected = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catch(effect, (error) =>
    S.is(boundaryAnswer)(error) ? Effect.fail(error) : Effect.die(error),
  );

export const TestingApiGroupLive = HttpApiBuilder.group(testingApi, "testing", (handlers) =>
  handlers
    .handle(
      "login",
      Effect.fnUntraced(function* ({ query }) {
        const session = yield* Testing.use((testingService) =>
          testingService.login({
            username: query.username,
            password: query.password,
            role: query.role === "null" ? null : query.role,
            name: query.name,
            email: query.email,
            onboarded: query.onboarded,
          }),
        );
        let response = HttpServerResponse.redirect("/dashboard");
        response = yield* setSessionCookie(response, session.token, session.expiresAt);
        return response;
      }, dieUnexpected),
    )
    .handle(
      "testimonialReminder",
      Effect.fnUntraced(function* ({ query }) {
        yield* Testing.use((testingService) =>
          testingService.setTestimonialReminder({
            username: query.username,
            promptEnabled: query.prompt_enabled ?? false,
            nextPromptAt: query.next_prompt_at ? new Date(query.next_prompt_at) : null,
          }),
        );
        return HttpServerResponse.redirect("/dashboard");
      }, dieUnexpected),
    )
    .handle(
      "clear",
      Effect.fnUntraced(function* () {
        yield* Testing.use((testingService) => testingService.clear());
        return HttpServerResponse.redirect("/login");
      }, dieUnexpected),
    )
    .handle(
      "seedSubmission",
      Effect.fnUntraced(function* ({ payload }) {
        const submissionId = yield* Testing.use((testingService) =>
          testingService.seedSubmission(payload),
        );
        return HttpServerResponse.jsonUnsafe({ submissionId });
      }, dieUnexpected),
    )
    .handle(
      "seedCourse",
      Effect.fnUntraced(function* ({ payload }) {
        const courseId = yield* Testing.use((testingService) => testingService.seedCourse(payload));
        return HttpServerResponse.jsonUnsafe({ success: true, courseId });
      }, dieUnexpected),
    )
    .handle(
      "seedMaterial",
      Effect.fnUntraced(function* ({ payload }) {
        const materialId = yield* Testing.use((testingService) =>
          testingService.seedMaterial(payload),
        );
        return HttpServerResponse.jsonUnsafe({ success: true, materialId });
      }, dieUnexpected),
    )
    .handle(
      "assignMaterial",
      Effect.fnUntraced(function* ({ query }) {
        const materialId = yield* Testing.use((testingService) =>
          testingService.assignMaterial({
            username: query.username,
            materialTitle: query.material_title,
            assignedTrackIndex: query.assigned_track_index,
          }),
        );
        return HttpServerResponse.jsonUnsafe({ success: true, materialId });
      }, dieUnexpected),
    )
    .handle(
      "enroll",
      Effect.fnUntraced(function* ({ query }) {
        const courseId = yield* Testing.use((testingService) =>
          testingService.enroll({
            username: query.username,
            courseTitle: query.course_title,
          }),
        );
        return HttpServerResponse.jsonUnsafe({ success: true, courseId });
      }, dieUnexpected),
    )
    .handle(
      "seedFamily",
      Effect.fnUntraced(function* ({ query }) {
        yield* Testing.use((testingService) =>
          testingService.seedFamily({
            slug: query.slug,
            name: query.name,
            ownerUsername: query.owner_username,
          }),
        );
        return HttpServerResponse.jsonUnsafe({ success: true });
      }, dieUnexpected),
    )
    .handle(
      "seedSubscription",
      Effect.fnUntraced(function* ({ query }) {
        yield* Testing.use((testingService) =>
          testingService.seedSubscription({
            username: query.username,
            plan: query.plan,
            status: query.status ?? "active",
            periodEndInDays: query.period_end_days ?? 30,
            cancelAtPeriodEnd: query.cancel_at_period_end ?? false,
          }),
        );
        return HttpServerResponse.jsonUnsafe({ success: true });
      }, dieUnexpected),
    )
    .handle(
      "seedFamilyMembership",
      Effect.fnUntraced(function* ({ query }) {
        yield* Testing.use((testingService) =>
          testingService.seedFamilyMembership({
            username: query.username,
            familySlug: query.family_slug,
            isOwner: query.is_owner ?? false,
            isBillingContact: query.is_billing_contact ?? false,
          }),
        );
        return HttpServerResponse.jsonUnsafe({ success: true });
      }, dieUnexpected),
    )
    .handle(
      "seedInvitation",
      Effect.fnUntraced(function* ({ query }) {
        const invitation = yield* Testing.use((testingService) =>
          testingService.seedInvitation({
            email: query.email,
            familySlug: query.family_slug,
            invitedRole: query.invited_role,
            expiresAt: query.expires_at ? new Date(query.expires_at) : undefined,
          }),
        );
        return HttpServerResponse.redirect(
          `/accept-invite?id=${invitation.invitationId}&code=${invitation.code}`,
        );
      }, dieUnexpected),
    )
    .handle(
      "seedDeleteAccount",
      Effect.fnUntraced(function* ({ query }) {
        const token = yield* Testing.use((testingService) =>
          testingService.seedDeleteAccount(query.username),
        );
        return HttpServerResponse.redirect(`/confirm-delete-account?token=${token}`);
      }, dieUnexpected),
    )
    .handle(
      "magicLink",
      Effect.fnUntraced(function* ({ query }) {
        const token = yield* Testing.use((testingService) =>
          testingService.seedMagicLink(query.username),
        );
        return HttpServerResponse.redirect(`/magic-login?token=${token}`);
      }, dieUnexpected),
    )
    .handle(
      "invitationLink",
      Effect.fnUntraced(function* ({ query }) {
        const link = yield* Testing.use((testingService) =>
          testingService.invitationLink(query.email),
        );
        return HttpServerResponse.redirect(
          `/invite?${new URLSearchParams({ id: link.id, token: link.token })}`,
        );
      }, dieUnexpected),
    )
    .handle(
      "expireInvitation",
      Effect.fnUntraced(function* ({ query }) {
        yield* Testing.use((testingService) => testingService.expireInvitation(query.email));
      }, dieUnexpected),
    )
    .handle(
      "seedMessage",
      Effect.fnUntraced(function* ({ payload }) {
        yield* Testing.use((testingService) =>
          testingService.seedMessage({
            senderUsername: payload.sender_username,
            recipientUsername: payload.recipient_username,
            body: payload.body,
          }),
        );
        return HttpServerResponse.jsonUnsafe({ success: true });
      }, dieUnexpected),
    )
    .handle(
      "seedLesson",
      Effect.fnUntraced(function* ({ query }) {
        yield* Testing.use((testingService) =>
          testingService.seedLesson({
            username: query.username,
            scheduledAt: query.scheduled_at,
            durationMinutes: query.duration_minutes ?? 60,
            locationType: query.location_type ?? "online",
            status: query.status ?? "scheduled",
          }),
        );
        return HttpServerResponse.jsonUnsafe({ success: true });
      }, dieUnexpected),
    )
    .handle(
      "connectCalendar",
      Effect.fnUntraced(function* () {
        yield* Testing.use((testingService) => testingService.connectCalendar());
        return HttpServerResponse.jsonUnsafe({ success: true });
      }, dieUnexpected),
    )
    .handle(
      "signInAsGoogle",
      Effect.fnUntraced(function* ({ query }) {
        // The account the next "Sign in with Google" comes back as.
        const fake = yield* Effect.serviceOption(GoogleIdentityFake);
        if (Option.isNone(fake)) {
          return yield* Effect.die("sign-in-as-google needs the Google fake (NODE_ENV=test)");
        }
        yield* fake.value.signInAs(query);
        return HttpServerResponse.jsonUnsafe({ success: true });
      }, dieUnexpected),
    )
    .handle(
      "seedStudioRates",
      Effect.fnUntraced(function* ({ payload }) {
        yield* StudioRates.use((rates) => rates.save(payload));
        return HttpServerResponse.jsonUnsafe({ success: true });
      }, dieUnexpected),
    )
    .handle(
      "payBookingDeposit",
      Effect.fnUntraced(function* ({ query }) {
        // Through the real webhook, as Stripe would deliver the paid Checkout Session.
        const event = yield* Testing.use((testingService) =>
          testingService.paidDepositEvent(query.username),
        );
        yield* StripeWebhook.use((webhook) => webhook.receive(event.body, event.signature));
        return HttpServerResponse.jsonUnsafe({ success: true });
      }, dieUnexpected),
    )
    .handle(
      "payBill",
      Effect.fnUntraced(function* ({ query }) {
        // Through the real webhook, as Stripe would deliver the paid Checkout Session.
        const event = yield* Testing.use((testingService) =>
          testingService.paidBillEvent(query.username, query.amount_cents),
        );
        yield* StripeWebhook.use((webhook) => webhook.receive(event.body, event.signature));
        return HttpServerResponse.jsonUnsafe({ success: true });
      }, dieUnexpected),
    )
    .handle(
      "payLifetimePass",
      Effect.fnUntraced(function* ({ query }) {
        // Through the real webhook, as Stripe would deliver the paid Checkout Session.
        const event = yield* Testing.use((testingService) =>
          testingService.paidPassEvent(query.username),
        );
        yield* StripeWebhook.use((webhook) => webhook.receive(event.body, event.signature));
        return HttpServerResponse.jsonUnsafe({ success: true });
      }, dieUnexpected),
    )
    .handle(
      "seedBill",
      Effect.fnUntraced(function* ({ query }) {
        yield* Testing.use((testingService) =>
          testingService.seedBill({ username: query.username, totalCents: query.total_cents }),
        );
        return HttpServerResponse.jsonUnsafe({ success: true });
      }, dieUnexpected),
    )
    .handle(
      "seedMileageSettings",
      Effect.fnUntraced(function* ({ payload }) {
        // As the admin settings page saves them, so a new home base queues every address's miles.
        yield* HomeAddresses.use((homeAddresses) => homeAddresses.saveSettings(payload));
        return HttpServerResponse.jsonUnsafe({ success: true });
      }, dieUnexpected),
    )
    .handle(
      "seedCredit",
      Effect.fnUntraced(function* ({ query }) {
        yield* Testing.use((testingService) =>
          testingService.seedCredit({ username: query.username, amountCents: query.amount_cents }),
        );
        return HttpServerResponse.jsonUnsafe({ success: true });
      }, dieUnexpected),
    )
    .handle(
      "seedRate",
      Effect.fnUntraced(function* ({ query }) {
        yield* Testing.use((testingService) =>
          testingService.seedRate({
            username: query.username,
            locationType: query.location_type,
            rateCents: query.rate_cents,
            durationMinutes: query.duration_minutes === "30" ? 30 : 60,
            billingModel: query.billing_model ?? "single_booking",
          }),
        );
        return HttpServerResponse.jsonUnsafe({ success: true });
      }, dieUnexpected),
    ),
);

/** The testing routes create users and sessions at will, so they refuse to build in production. */
export const TestingLive = Layer.unwrap(
  Effect.gen(function* () {
    if ((yield* Config.String("NODE_ENV")) === "production")
      return yield* new TestingApiInProductionError();
    return TestingApiGroupLive;
  }),
);

export const TestingHttpApiLive = HttpApiBuilder.layer(testingApi).pipe(
  Layer.provide(TestingLive),
  Layer.provide(FailureBoundaryLayer.make(FailureBoundary, toHttpError)),
  HttpRouter.provideRequest(Testing.layer),
);
