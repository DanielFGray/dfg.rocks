import { Config, Effect, Layer } from "effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Etag from "effect/http/Etag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as BunRedis from "@effect/platform-bun/BunRedis";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodePath from "@effect/platform-node/NodePath";
import { Contract } from "../shared/httpApi.js";
import { FailureBoundary } from "../shared/api/failureBoundary.js";
import { toHttpError } from "./dbErrors.js";
import { FailureBoundaryLayer } from "@danielfgray/stompbox/http/server";
import { AuthApiGroupLive } from "./api/auth.js";
import { CoursesApiGroupLive, CoursesAdminApiGroupLive } from "./api/courses.js";
import { MaterialsApiGroupLive, MaterialsAdminApiGroupLive } from "./api/materials.js";
import { PracticeApiGroupLive, PracticeAdminApiGroupLive } from "./api/practice.js";
import { MessagesApiGroupLive } from "./api/messages.js";
import { NoticesApiGroupLive, NoticesPublicApiGroupLive } from "./api/notices.js";
import { PushApiGroupLive } from "./api/push.js";
import { LessonsApiGroupLive, LessonsAdminApiGroupLive } from "./api/lessons.js";
import { AccountsApiGroupLive } from "./api/accounts.js";
import { TestimonialsApiGroupLive, TestimonialsAdminApiGroupLive } from "./api/testimonials.js";
import { FamiliesApiGroupLive, FamiliesAdminApiGroupLive } from "./api/families.js";
import { RealtimeApiGroupLive } from "./api/realtime.js";
import { CalendarConnectAdminApiGroupLive, CalendarAdminApiGroupLive } from "./api/calendar.js";
import { GuardsLive } from "./api/guards.js";
import { StudentsAdminApiGroupLive } from "./api/students.js";
import { PeopleStaffApiGroupLive, PeopleAdminApiGroupLive } from "./api/people.js";
import {
  InvitationsStaffApiGroupLive,
  InvitationsPublicApiGroupLive,
  JoinRequestsApiGroupLive,
} from "./api/invitations.js";
import { OnboardingApiGroupLive } from "./api/onboarding.js";
import { MonthlyBillingAdminApiGroupLive } from "./api/monthlyBilling.js";
import { PayersAdminApiGroupLive } from "./api/payers.js";
import { BillsAdminApiGroupLive } from "./api/bills.js";
import { PaymentsAdminApiGroupLive } from "./api/payments.js";
import { CreditsAdminApiGroupLive } from "./api/credits.js";
import { BillingRatesAdminApiGroupLive } from "./api/billingRates.js";
import { MyBillsApiGroupLive } from "./api/myBills.js";
import { SubscriptionsApiGroupLive } from "./api/subscriptions.js";
import {
  HomeAddressesApiGroupLive,
  HomeAddressesStaffApiGroupLive,
  MileageSettingsAdminApiGroupLive,
} from "./api/homeAddresses.js";
import { HealthApiGroupLive } from "./api/health.js";
import { PublicApiGroupLive } from "./api/public.js";
import {
  BetaApplicationsApiGroupLive,
  BetaApplicationsAdminApiGroupLive,
} from "./api/betaApplications.js";
import { databaseLayer } from "./databaseLayer.js";
import { ValkeyReady } from "./dependencies.js";
import { Lessons } from "./services/lessons.js";
import { Auth } from "./services/auth.js";
import { Worker } from "../worker/worker.js";
import type { InProcessApi } from "./inProcessApi.js";
import { BillingLedger } from "./services/billingLedger.js";
import { Files } from "./services/files.js";
import { MyBills } from "./services/myBills.js";
import { Stripe } from "./services/stripe.js";
import { StripeWebhook } from "./services/stripeWebhook.js";
import { GoogleCalendar } from "./services/googleCalendar.js";
import { HomeAddresses } from "./services/homeAddresses.js";
import { PaymentHandles } from "./services/paymentHandles.js";
import { PaymentHandlesAdminApiGroupLive } from "./api/paymentHandles.js";
import { StudioRates } from "./services/studioRates.js";
import { GoogleIdentity } from "./services/googleIdentity.js";
import { StudioRatesAdminApiGroupLive } from "./api/studioRates.js";
import { DrivingRoutes } from "./services/drivingRoutes.js";
import { LessonPolicy } from "./services/lessonPolicy.js";
import { Contact } from "./services/contact.js";
import { BetaApplications } from "./services/betaApplications.js";
import { OAuth } from "./services/oauth.js";
import { Pdf } from "./services/pdf.js";
import { RateLimit } from "./rateLimit.js";
import { RecurringSchedule } from "./services/recurringSchedule.js";
import { Realtime } from "./services/realtime.js";
import { Messages } from "./services/messages.js";
import { Notices } from "./services/notices.js";
import { Push } from "./services/push.js";
import { Practice } from "./services/practice.js";
import { Materials } from "./services/materials.js";
import { Courses } from "./services/courses.js";
import { Families } from "./services/families.js";
import { Invitations } from "./services/invitations.js";
import { Onboarding } from "./services/onboarding.js";
import { StudentProfiles } from "./services/studentProfiles.js";
import { StaticScores } from "./services/staticScores.js";
import { Account } from "./services/account.js";
import { Testimonials } from "./services/testimonials.js";
import { Sessions } from "./services/sessions.js";
import { Storage } from "./services/storage.js";
import { TestimonialReminder } from "./services/testimonialReminder.js";
import { Users } from "./services/users.js";
import { Students } from "./services/students.js";
import { People } from "./services/people.js";

const infrastructureLayer = Layer.mergeAll(
  NodeHttpPlatform.layer,
  NodePath.layer,
  Etag.layer,
  FetchHttpClient.layer,
  databaseLayer,
).pipe(Layer.provideMerge(NodeFileSystem.layer));

// By default Bun's client stops after a few reconnect attempts and stays
// closed when Valkey returns, and it holds commands while it reconnects.
// With these options it keeps reconnecting, and a command fails at once
// while it is not connected, so a request does not wait on an outage. The
// client connects on first use; the boot waits for it (ValkeyReady).
const valkeyClient = BunRedis.layerConfig({
  url: Config.String("VALKEY_URL"),
  maxRetries: Config.succeed(1_000_000),
  enableOfflineQueue: Config.succeed(false),
});

const rateLimiterWithValkey = Layer.mergeAll(ValkeyReady, RateLimit.layer).pipe(
  Layer.provide(valkeyClient),
);

const rateLimitLayer = Layer.unwrap(
  Effect.map(Config.String("NODE_ENV"), (mode) =>
    mode === "production" ? rateLimiterWithValkey : RateLimit.layerTest,
  ),
);

// E2E runs (NODE_ENV=test) answer Stripe's HTTP calls from a fake, so the test server never sends a
// request to Stripe. The fake module loads only then, as the testing routes do.
const stripeLayer = Layer.unwrap(
  Effect.gen(function* () {
    if ((yield* Config.String("NODE_ENV")) !== "test") return Stripe.layer;
    const { stripeFakeHttp } = yield* Effect.promise(() => import("./services/stripeFake.js"));
    return Stripe.layerWithHttp(stripeFakeHttp);
  }),
);

// E2E runs answer Google Calendar from an in-memory calendar. CalendarFake stays in the context, so
// the testing API can connect and empty it; outside E2E it is absent.
const googleCalendarLayer = Layer.unwrap(
  Effect.gen(function* () {
    if ((yield* Config.String("NODE_ENV")) !== "test") return GoogleCalendar.layer;
    const { CalendarFake } = yield* Effect.promise(
      () => import("./services/googleCalendarFake.js"),
    );
    return GoogleCalendar.layerWithHttp(CalendarFake.layerHttp).pipe(
      Layer.provideMerge(CalendarFake.layer),
    );
  }),
);

// E2E runs sign in as the account the testing API names, with no request to Google.
// GoogleIdentityFake stays in the context for that API; outside E2E it is absent.
const googleIdentityLayer = Layer.unwrap(
  Effect.gen(function* () {
    if ((yield* Config.String("NODE_ENV")) !== "test") return GoogleIdentity.layer;
    const { GoogleIdentityFake } = yield* Effect.promise(
      () => import("./services/googleIdentityFake.js"),
    );
    return GoogleIdentityFake.layerIdentity;
  }),
);

// E2E runs answer OpenRouteService from a fake that places an address by its text, so no address
// leaves the test server. The fake module loads only then.
const drivingRoutesLayer = Layer.unwrap(
  Effect.gen(function* () {
    if ((yield* Config.String("NODE_ENV")) !== "test") return DrivingRoutes.layer;
    const { openRouteServiceFakeHttp } = yield* Effect.promise(
      () => import("./services/openRouteServiceFake.js"),
    );
    return DrivingRoutes.layerWithHttp(openRouteServiceFakeHttp);
  }),
);

// E2E runs (NODE_ENV=test) post pushes to a fake push service, so no push leaves the test server.
const pushLayer = Layer.unwrap(
  Effect.gen(function* () {
    if ((yield* Config.String("NODE_ENV")) !== "test") return Push.layer;
    const { PushFake } = yield* Effect.promise(() => import("./services/pushFake.js"));
    return Push.layer.pipe(Layer.provide(PushFake.layerHttp), Layer.provideMerge(PushFake.layer));
  }),
).pipe(Layer.provide(Notices.layer));

const servicesLayer = Layer.mergeAll(
  Realtime.layer,
  googleCalendarLayer,
  HomeAddresses.layerNoDeps.pipe(Layer.provide(drivingRoutesLayer)),
  Sessions.layer,
  Lessons.layer,
  RecurringSchedule.layer,
  LessonPolicy.layer,
  Auth.layer,
  MyBills.layer,
  PaymentHandles.layer,
  StudioRates.layer,
  stripeLayer,
  // The webhook calls Stripe through the same client as the app, so E2E's fake answers it too.
  StripeWebhook.layer.pipe(Layer.provide(stripeLayer)),
  Pdf.layer,
  BillingLedger.layer,
  rateLimitLayer,
  Files.layer,
  Contact.layer,
  BetaApplications.layer,
  OAuth.layer.pipe(Layer.provideMerge(googleIdentityLayer)),
  Testimonials.layer,
  Account.layer,
  Families.layer,
  Invitations.layer,
  Onboarding.layer,
  StudentProfiles.layer,
  Courses.layer,
  Materials.layer,
  Practice.layer,
  Messages.layer,
  Notices.layer,
  pushLayer,
  Storage.layer,
  StaticScores.layer,
  TestimonialReminder.layer,
  Users.layer,
  Students.layer,
  People.layer,
).pipe(Layer.provideMerge(infrastructureLayer));

/** The services every request and server function uses, without the job runner. */
export const applicationLayer = servicesLayer;

/** The services the API handler runs on: the application services and the job runner. */
export type ApplicationServices = Layer.Success<typeof applicationLayer> | Worker;

/** The services of the server process: those of the API handler, and the API in this process. */
export type AppServices = ApplicationServices | InProcessApi;

const GroupHandlersLive = Layer.mergeAll(
  HealthApiGroupLive,
  PublicApiGroupLive,
  AuthApiGroupLive,
  CoursesApiGroupLive,
  CoursesAdminApiGroupLive,
  MaterialsApiGroupLive,
  MaterialsAdminApiGroupLive,
  PracticeApiGroupLive,
  PracticeAdminApiGroupLive,
  BetaApplicationsApiGroupLive,
  BetaApplicationsAdminApiGroupLive,
  MessagesApiGroupLive,
  NoticesApiGroupLive,
  NoticesPublicApiGroupLive,
  PushApiGroupLive,
  LessonsApiGroupLive,
  LessonsAdminApiGroupLive,
  AccountsApiGroupLive,
  TestimonialsApiGroupLive,
  TestimonialsAdminApiGroupLive,
  FamiliesApiGroupLive,
  FamiliesAdminApiGroupLive,
  RealtimeApiGroupLive,
  CalendarConnectAdminApiGroupLive,
  CalendarAdminApiGroupLive,
  PeopleStaffApiGroupLive,
  PeopleAdminApiGroupLive,
  InvitationsStaffApiGroupLive,
  InvitationsPublicApiGroupLive,
  JoinRequestsApiGroupLive,
  OnboardingApiGroupLive,
  StudentsAdminApiGroupLive,
  MonthlyBillingAdminApiGroupLive,
  PayersAdminApiGroupLive,
  BillsAdminApiGroupLive,
  PaymentsAdminApiGroupLive,
  CreditsAdminApiGroupLive,
  BillingRatesAdminApiGroupLive,
  MyBillsApiGroupLive,
  SubscriptionsApiGroupLive,
  HomeAddressesApiGroupLive,
  HomeAddressesStaffApiGroupLive,
  MileageSettingsAdminApiGroupLive,
  StudioRatesAdminApiGroupLive,
  PaymentHandlesAdminApiGroupLive,
);

const ApiLive = HttpApiBuilder.layer(Contract).pipe(
  Layer.provide(GroupHandlersLive),
  Layer.provide(GuardsLive),
  Layer.provide(FailureBoundaryLayer.make(FailureBoundary, toHttpError)),
);

/** The testing routes are imported only outside production, so the production bundle never loads them. */
const TestingMountLive = Layer.unwrap(
  Effect.gen(function* () {
    if ((yield* Config.String("NODE_ENV")) === "production") return Layer.empty;
    const { TestingHttpApiLive } = yield* Effect.promise(() => import("./api/testing.js"));
    return TestingHttpApiLive;
  }),
);

/** Every /api route. Handlers find the services they use per request. */
export const HttpApiLive = Layer.mergeAll(ApiLive, TestingMountLive);
