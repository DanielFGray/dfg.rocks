// @entrypoint: graphile-worker calls the tasks, which run with the worker's context.
import { EmailDelivery, Mailer } from "@danielfgray/stompbox/mail";
import { effectTask, runWorker } from "@danielfgray/stompbox/worker";
import { Config, Context, Effect, Layer, Path, Schema } from "effect";

import packageJson from "../package.json" with { type: "json" };
import {
  AccountMail,
  AuditEvent,
  DeleteAccount,
  ForgotPassword,
  ForgotPasswordUnregistered,
  MagicLink,
  SendVerification,
} from "./accountMail.js";
import { EmailDeliveryLive, QueuedEmail } from "./email/mailKinds.js";
import { WorkerDirectory } from "./config.js";
import { CalendarSync, CalendarSyncJob } from "./calendar/calendarSync.js";
import { BillingLedger } from "../server/services/billingLedger.js";
import { RecurringSchedule, PrepaidPeriod } from "../server/services/recurringSchedule.js";
import { Invitations, SendInvitation } from "../server/services/invitations.js";
import { TestimonialReminder } from "../server/services/testimonialReminder.js";
import { HomeAddresses, MilesJob } from "../server/services/homeAddresses.js";
import { BillEmail, BillEmails } from "../server/services/billEmails.js";
import { OwnerPool } from "../server/pools.js";
import {
  MessageNotices,
  MessageNotify,
  UnreadMessagesEmail,
  MessagePush,
} from "../server/services/messageNotices.js";
import { LessonNotices, LessonNotify, LessonPush } from "../server/services/lessonNotices.js";

export class WorkerJobs extends Context.Service<WorkerJobs>()("dfg-rocks/worker/WorkerJobs", {
  /** The decoded job list shared by the runner and its integration tests. */
  make: Effect.gen(function* () {
    const mail = yield* AccountMail;
    const delivery = yield* EmailDelivery;
    const calendar = yield* CalendarSync;
    const billing = yield* BillingLedger;
    const recurring = yield* RecurringSchedule;
    const invitations = yield* Invitations;
    const reminders = yield* TestimonialReminder;
    // The application's instance, so E2E jobs call the same OpenRouteService fake the API uses.
    const homeAddresses = yield* HomeAddresses;
    const messageNotices = yield* MessageNotices;
    const billEmails = yield* BillEmails;
    const lessonNotices = yield* LessonNotices;
    const context = yield* Effect.context<OwnerPool>();
    const task = effectTask(context);
    const empty = Schema.Struct({});
    return {
      send_email: task(QueuedEmail, delivery.send),
      lessons__sync_calendar_event: task(CalendarSyncJob, calendar.sync),
      user__audit: task(AuditEvent, (event, helpers) => mail.audit(event, helpers.job.created_at)),
      user__forgot_password: task(ForgotPassword, mail.forgotPassword),
      user__magic_link: task(MagicLink, mail.magicLink),
      user__forgot_password_unregistered_email: task(
        ForgotPasswordUnregistered,
        mail.forgotPasswordUnregistered,
      ),
      user__send_delete_account_email: task(DeleteAccount, mail.sendDeleteAccount),
      user_emails__send_verification: task(SendVerification, mail.sendVerification),
      family_invitations__send_invite: task(SendInvitation, invitations.sendInvitation),
      bills__email: task(BillEmail, billEmails.send),
      bills__remind: task(empty, () => billEmails.remindDue()),
      bills__issue_monthly: task(empty, () => billing.issueMonthly().pipe(Effect.asVoid)),
      lessons__generate_prepaid_period: task(PrepaidPeriod, recurring.generatePrepaidPeriod),
      testimonials__reminder_sweep: task(empty, () => reminders.sweep()),
      home_addresses__miles: task(MilesJob, homeAddresses.computeMiles),
      home_addresses__miles_all: task(empty, () => homeAddresses.queueAllMiles()),
      gcal__sync: task(empty, () => calendar.poll()),
      messages__notify: task(MessageNotify, messageNotices.notify),
      messages__email_unread: task(UnreadMessagesEmail, messageNotices.emailUnread),
      messages__push: task(MessagePush, messageNotices.pushMessage),
      lessons__notify_change: task(LessonNotify, lessonNotices.notify),
      lessons__push: task(LessonPush, lessonNotices.push),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(
      Layer.mergeAll(
        AccountMail.layer,
        EmailDeliveryLive,
        // The application's GoogleCalendar, so E2E jobs write to the same fake the API reads.
        CalendarSync.layerNoDeps,
        BillingLedger.layer,
        RecurringSchedule.layer,
        Invitations.layer,
        TestimonialReminder.layer,
        MessageNotices.layer,
        LessonNotices.layer,
        BillEmails.layer,
      ),
    ),
    Layer.provide(Mailer.layerConfig({ defaultFrom: packageJson.fromEmail })),
  );
}

/**
 * The graphile-worker runner, inside the server process. Building the layer
 * starts the runner before the server binds, so `/healthz` cannot race runner
 * startup. A runner that cannot start fails this layer, so the server does not
 * bind. Job processing stays in the background, and `isRunning` lets
 * `/healthz` report if the runner stops after startup.
 *
 * The runner stops when the layer's scope closes, before the RateLimiter and
 * platform services its jobs use are released.
 */
export class Worker extends Context.Service<Worker>()("dfg-rocks/worker", {
  make: Effect.gen(function* () {
    const connectionString = yield* Config.Redacted("DATABASE_URL");
    const path = yield* Path.Path;
    const workerDirectory = yield* WorkerDirectory;
    const taskList = yield* WorkerJobs;
    return yield* runWorker({
      connectionString,
      taskList,
      crontabFile: path.join(workerDirectory, "crontab"),
    });
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(WorkerJobs.layer));
}
