/**
 * Testing API -- server-side test helpers for E2E tests.
 * Enabled outside production so local development can use the helpers too.
 */
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Config, Effect, Layer, Schema as S } from "effect";
import { ContactMethod } from "../../shared/contactOptions.js";
import {
  BadRequestErrorSchema,
  ConflictErrorSchema,
  InternalServerErrorSchema,
  NotFoundErrorSchema,
} from "../../shared/httpApiErrors.js";
import { SubscriptionPlan } from "../../shared/api/subscriptions.js";
import { adaptHttpApiErrors } from "../httpApiErrors.js";
import { Testing } from "../services/testing.js";
import {
  BooleanFromString,
  ContentVisibility,
  FamilyInviteRole,
  LessonStatus,
  LocationType,
} from "../../shared/schemas.js";
import { normalizeToResponse, setSessionCookie } from "./raw.js";

const TestingLoginQuery = S.Struct({
  username: S.optional(S.String),
  password: S.optional(S.String),
  role: S.optional(
    S.Union([S.Literal("admin"), S.Literal("teacher"), S.Literal("student"), S.Literal("parent")]),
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

const TestingSeedInvitationQuery = S.Struct({
  email: S.String,
  family_slug: S.optional(S.String),
  invited_role: S.optional(FamilyInviteRole),
  expires_at: S.optional(S.String),
});

const TestingSeedDeleteAccountQuery = S.Struct({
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

const testingErrors = [
  BadRequestErrorSchema,
  NotFoundErrorSchema,
  ConflictErrorSchema,
  InternalServerErrorSchema,
] as const;

export const testingGroup = HttpApiGroup.make("testing")
  .add(
    HttpApiEndpoint.get("login", "/testing/login", {
      error: testingErrors,
      query: TestingLoginQuery,
    }),
  )
  .add(
    HttpApiEndpoint.get("testimonialReminder", "/testing/testimonial-reminder", {
      error: testingErrors,
      query: TestingTestimonialReminderQuery,
    }),
  )
  .add(HttpApiEndpoint.get("clear", "/testing/clear", { error: testingErrors }))
  .add(
    HttpApiEndpoint.post("seedSubmission", "/testing/seed-submission", {
      error: testingErrors,
      payload: SeedSubmissionPayload,
    }),
  )
  .add(
    HttpApiEndpoint.post("seedCourse", "/testing/seed-course", {
      error: testingErrors,
      payload: SeedCoursePayload,
    }),
  )
  .add(
    HttpApiEndpoint.post("seedMaterial", "/testing/seed-material", {
      error: testingErrors,
      payload: SeedMaterialPayload,
    }),
  )
  .add(
    HttpApiEndpoint.get("assignMaterial", "/testing/assign-material", {
      error: testingErrors,
      query: TestingAssignMaterialQuery,
    }),
  )
  .add(
    HttpApiEndpoint.get("enroll", "/testing/enroll", {
      error: testingErrors,
      query: TestingEnrollQuery,
    }),
  )
  .add(
    HttpApiEndpoint.get("seedFamily", "/testing/seed-family", {
      error: testingErrors,
      query: TestingSeedFamilyQuery,
    }),
  )
  .add(
    HttpApiEndpoint.get("seedFamilyMembership", "/testing/seed-family-membership", {
      error: testingErrors,
      query: TestingSeedFamilyMembershipQuery,
    }),
  )
  .add(
    HttpApiEndpoint.get("seedSubscription", "/testing/seed-subscription", {
      error: testingErrors,
      query: TestingSeedSubscriptionQuery,
    }),
  )
  .add(
    HttpApiEndpoint.get("seedInvitation", "/testing/seed-invitation", {
      error: testingErrors,
      query: TestingSeedInvitationQuery,
    }),
  )
  .add(
    HttpApiEndpoint.get("seedDeleteAccount", "/testing/seed-delete-account", {
      error: testingErrors,
      query: TestingSeedDeleteAccountQuery,
    }),
  )
  .add(
    HttpApiEndpoint.get("invitationLink", "/testing/invitation-link", {
      error: testingErrors,
      query: TestingInvitationLinkQuery,
    }),
  )
  .add(
    HttpApiEndpoint.get("expireInvitation", "/testing/expire-invitation", {
      error: testingErrors,
      query: TestingInvitationLinkQuery,
    }),
  )
  .add(
    HttpApiEndpoint.post("seedMessage", "/testing/seed-message", {
      error: testingErrors,
      payload: SeedMessagePayload,
    }),
  )
  .add(
    HttpApiEndpoint.get("seedLesson", "/testing/seed-lesson", {
      error: testingErrors,
      query: TestingSeedLessonQuery,
    }),
  )
  .prefix("/api");

const testingApi = HttpApi.make("dfg").add(testingGroup);

const testingErrorStatuses = [400, 404, 409, 500] as const;

// Testing endpoints intentionally return redirects or ad-hoc raw JSON responses.
const adaptTestingHandler = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  adaptHttpApiErrors(effect, testingErrorStatuses).pipe(Effect.map(normalizeToResponse));

/** The testing API as its own router layer. app.ts imports this module only outside production. */

export class TestingApiInProductionError extends S.TaggedError<
  TestingApiInProductionError,
  { readonly brand: unique symbol }
>()("TestingApiInProductionError", {}) {}

export const TestingApiGroupLive = HttpApiBuilder.group(testingApi, "testing", (handlers) =>
  handlers
    .handle(
      "login",
      Effect.fnUntraced(function* ({ query }) {
        const session = yield* Testing.use((testingService) =>
          testingService.login({
            username: query.username,
            password: query.password,
            role: query.role,
            name: query.name,
            email: query.email,
            onboarded: query.onboarded,
          }),
        );
        let response = HttpServerResponse.redirect("/dashboard");
        response = yield* setSessionCookie(response, session.token, session.expiresAt);
        return response;
      }, adaptTestingHandler),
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
      }, adaptTestingHandler),
    )
    .handle(
      "clear",
      Effect.fnUntraced(function* () {
        yield* Testing.use((testingService) => testingService.clear());
        return HttpServerResponse.redirect("/login");
      }, adaptTestingHandler),
    )
    .handle(
      "seedSubmission",
      Effect.fnUntraced(function* ({ payload }) {
        const submissionId = yield* Testing.use((testingService) =>
          testingService.seedSubmission(payload),
        );
        return HttpServerResponse.jsonUnsafe({ submissionId });
      }, adaptTestingHandler),
    )
    .handle(
      "seedCourse",
      Effect.fnUntraced(function* ({ payload }) {
        const courseId = yield* Testing.use((testingService) => testingService.seedCourse(payload));
        return HttpServerResponse.jsonUnsafe({ success: true, courseId });
      }, adaptTestingHandler),
    )
    .handle(
      "seedMaterial",
      Effect.fnUntraced(function* ({ payload }) {
        const materialId = yield* Testing.use((testingService) =>
          testingService.seedMaterial(payload),
        );
        return HttpServerResponse.jsonUnsafe({ success: true, materialId });
      }, adaptTestingHandler),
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
      }, adaptTestingHandler),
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
      }, adaptTestingHandler),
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
      }, adaptTestingHandler),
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
      }, adaptTestingHandler),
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
      }, adaptTestingHandler),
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
      }, adaptTestingHandler),
    )
    .handle(
      "seedDeleteAccount",
      Effect.fnUntraced(function* ({ query }) {
        const token = yield* Testing.use((testingService) =>
          testingService.seedDeleteAccount(query.username),
        );
        return HttpServerResponse.redirect(`/confirm-delete-account?token=${token}`);
      }, adaptTestingHandler),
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
      }, adaptTestingHandler),
    )
    .handle(
      "expireInvitation",
      Effect.fnUntraced(function* ({ query }) {
        yield* Testing.use((testingService) => testingService.expireInvitation(query.email));
      }, adaptTestingHandler),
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
      }, adaptTestingHandler),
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
      }, adaptTestingHandler),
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
  HttpRouter.provideRequest(Testing.layer),
);
