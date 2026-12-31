import { EmailDelivery, mailKind, queuedEmail } from "@danielfgray/stompbox/mail";
import { Effect, Layer, Path, Schema } from "effect";

import packageJson from "../../package.json" with { type: "json" };
import { WorkerDirectory } from "../config.js";

/**
 * The app's mail kinds: each names an MJML file in `worker/templates/` and the
 * variables that file reads. The services queue them as `send_email` jobs.
 */
export const verifyEmail = mailKind("verify_email.mjml", {
  token: Schema.String,
  verifyLink: Schema.String,
});

export const passwordReset = mailKind("password_reset.mjml", {
  token: Schema.String,
  resetLink: Schema.String,
});

export const passwordResetUnregistered = mailKind("password_reset_unregistered.mjml", {
  email: Schema.String,
});

export const magicLink = mailKind("magic_link.mjml", {
  token: Schema.String,
  loginLink: Schema.String,
});

export const deleteAccount = mailKind("delete_account.mjml", {
  token: Schema.String,
  deleteLink: Schema.String,
});

/** A security notice: exempt from the per-address cap. */
export const accountActivity = mailKind(
  "account_activity.mjml",
  { userName: Schema.String, eventDescription: Schema.String, eventTime: Schema.String },
  { notice: true },
);

/** A family offer to someone who already has an account: they log in to answer it. */
export const familyInvitation = mailKind("invitation.mjml", {
  familyName: Schema.String,
  inviterName: Schema.String,
  loginLink: Schema.String,
});

/** An account an invitation created: the link logs its owner in. Empty strings mean "not given". */
export const accountInvitation = mailKind("account_invitation.mjml", {
  inviteeName: Schema.String,
  inviterName: Schema.String,
  message: Schema.String,
  loginLink: Schema.String,
});

export const testimonialReminder = mailKind("testimonial_reminder.mjml", {
  displayName: Schema.String,
  testimonialLink: Schema.String,
});

/**
 * A new contact submission, for the admin. A reply link is empty when the visitor did not tick
 * that method, and the template leaves its button out.
 */
export const contactSubmission = mailKind("contact_submission.mjml", {
  name: Schema.String,
  email: Schema.String,
  phone: Schema.String,
  contactMethods: Schema.String,
  instrument: Schema.String,
  format: Schema.String,
  message: Schema.String,
  replyEmailLink: Schema.String,
  callLink: Schema.String,
  textLink: Schema.String,
  inviteLink: Schema.String,
  inboxLink: Schema.String,
  calendarLink: Schema.String,
});

/** A new beta application, for the operator. `teacherCount` reads "solo teacher" or "N teachers". */
export const betaApplication = mailKind("beta_application.mjml", {
  name: Schema.String,
  email: Schema.String,
  instruments: Schema.String,
  studentCount: Schema.String,
  teacherCount: Schema.String,
  currentTools: Schema.String,
});

/**
 * The unread messages a user is told about (server/services/messageNotices.ts). `to` names the
 * child a parent's message was for, and is empty on the recipient's own email. `earlier` counts
 * the older unread messages the email leaves out.
 */
export const unreadMessages = mailKind("unread_messages.mjml", {
  displayName: Schema.String,
  rows: Schema.Array(
    Schema.Struct({
      from: Schema.String,
      to: Schema.String,
      sentAt: Schema.String,
      body: Schema.String,
    }),
  ),
  earlier: Schema.Finite,
  messagesLink: Schema.String,
  unsubscribeLink: Schema.String,
});

/** Lessons booked, moved or cancelled (server/services/lessonNotices.ts), one row per lesson. */
export const lessonChange = mailKind("lesson_change.mjml", {
  displayName: Schema.String,
  heading: Schema.String,
  rows: Schema.Array(Schema.Struct({ text: Schema.String })),
  lessonsLink: Schema.String,
  unsubscribeLink: Schema.String,
});

/** A bill's invoice or reminder: what is owed, the lines, and a button that opens the bill. */
export const billEmail = mailKind("bill_email.mjml", {
  displayName: Schema.String,
  heading: Schema.String,
  intro: Schema.String,
  amountDue: Schema.String,
  rows: Schema.Array(Schema.Struct({ description: Schema.String, amount: Schema.String })),
  billLink: Schema.String,
});

const kinds = [
  verifyEmail,
  passwordReset,
  passwordResetUnregistered,
  magicLink,
  deleteAccount,
  accountActivity,
  familyInvitation,
  accountInvitation,
  testimonialReminder,
  contactSubmission,
  betaApplication,
  unreadMessages,
  lessonChange,
  billEmail,
];

/** The payload of a `send_email` job. */
export const QueuedEmail = queuedEmail(kinds);
export type QueuedEmail = typeof QueuedEmail.Type;

/**
 * Renders the kinds above. Templates come from `WORKER_DIR`, relative to the
 * working directory: the production server is one bundle, so a path relative to
 * this module would point into it.
 */
export const EmailDeliveryLive = Layer.unwrap(
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const workerDirectory = yield* WorkerDirectory;
    return EmailDelivery.layer({
      kinds,
      // The app's layer graph has no RateLimiter service yet, only RateLimit.
      cap: false,
      templates: path.join(workerDirectory, "templates"),
      brand: { projectName: packageJson.projectName, legalText: packageJson.legalText },
    });
  }),
);
