import { EmailDelivery, MailCapture, Mailer } from "@danielfgray/stompbox/mail";
import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { ConfigProvider, Effect, Layer } from "effect";

import {
  accountActivity,
  accountInvitation,
  betaApplication,
  billEmail,
  contactSubmission,
  deleteAccount,
  EmailDeliveryLive,
  familyInvitation,
  lessonChange,
  magicLink,
  passwordReset,
  passwordResetUnregistered,
  type QueuedEmail,
  testimonialReminder,
  unreadMessages,
  verifyEmail,
} from "./mailKinds.js";

const options = { to: "player@example.invalid", subject: "Subject" };

/** A new-contact mail for a visitor who ticked Call and Text, with `variables` over it. */
const contactJob = (
  variables: Partial<typeof contactSubmission.schema.Type.variables>,
): QueuedEmail => ({
  options,
  template: contactSubmission.template,
  variables: {
    name: "Visitor",
    email: "v@example.invalid",
    phone: "409-555-0100",
    contactMethods: "call, text",
    instrument: "guitar",
    format: "in-person",
    message: "hello",
    replyEmailLink: "",
    callLink: "https://x.invalid/submissions?id=1&action=call",
    textLink: "https://x.invalid/submissions?id=1&action=text",
    inviteLink: "https://x.invalid/submissions?id=1&action=invite",
    inboxLink: "https://x.invalid/submissions?id=1",
    calendarLink: "https://calendar.invalid/render?action=TEMPLATE",
    ...variables,
  },
});

/** One job per kind, with a value its template must print. */
const jobs: ReadonlyArray<readonly [job: QueuedEmail, expected: string]> = [
  [
    {
      options,
      template: verifyEmail.template,
      variables: { token: "t", verifyLink: "https://x.invalid/verify" },
    },
    "https://x.invalid/verify",
  ],
  [
    {
      options,
      template: passwordReset.template,
      variables: { token: "t", resetLink: "https://x.invalid/reset" },
    },
    "https://x.invalid/reset",
  ],
  [
    {
      options,
      template: passwordResetUnregistered.template,
      variables: { email: "nobody@example.invalid" },
    },
    "nobody@example.invalid",
  ],
  [
    {
      options,
      template: magicLink.template,
      variables: { token: "t", loginLink: "https://x.invalid/login" },
    },
    "https://x.invalid/login",
  ],
  [
    {
      options,
      template: deleteAccount.template,
      variables: { token: "t", deleteLink: "https://x.invalid/delete" },
    },
    "https://x.invalid/delete",
  ],
  [
    {
      options,
      template: accountActivity.template,
      variables: { userName: "Pat", eventDescription: "Password changed", eventTime: "Nov 10" },
    },
    "Password changed",
  ],
  [
    {
      options,
      template: familyInvitation.template,
      variables: {
        familyName: "Sam Family",
        inviterName: "Pat",
        loginLink: "https://x.invalid/dashboard",
      },
    },
    "https://x.invalid/dashboard",
  ],
  [
    {
      options,
      template: accountInvitation.template,
      variables: {
        inviteeName: "Jane",
        inviterName: "Dan",
        message: "See you Tuesday!",
        loginLink: "https://x.invalid/invite?id=1&token=t",
      },
    },
    "See you Tuesday!",
  ],
  [
    {
      options,
      template: accountInvitation.template,
      variables: {
        inviteeName: "",
        inviterName: "",
        message: "",
        loginLink: "https://x.invalid/invite?id=2&token=t",
      },
    },
    "https://x.invalid/invite?id=2&token=t",
  ],
  [
    {
      options,
      template: testimonialReminder.template,
      variables: { displayName: "Pat", testimonialLink: "https://x.invalid/dashboard" },
    },
    "https://x.invalid/dashboard",
  ],
  [contactJob({}), "https://x.invalid/submissions?id=1&action=call"],
  [
    {
      options,
      template: unreadMessages.template,
      variables: {
        displayName: "Pat",
        rows: [
          { from: "Dan", to: "Sam", sentAt: "Tue, Dec 8, 2:11 PM", body: "Bring your sticks" },
        ],
        earlier: 0,
        messagesLink: "https://x.invalid/messages",
        unsubscribeLink: "https://x.invalid/unsubscribe?token=t",
      },
    },
    "Dan to Sam",
  ],
  [
    {
      options,
      template: lessonChange.template,
      variables: {
        displayName: "Pat",
        heading: "2 lessons booked for Sam",
        rows: [
          { text: "Mon, Mar 4, 4:00 PM · 60 min · Online" },
          { text: "Mon, Mar 11, 4:00 PM · 60 min · Online" },
        ],
        lessonsLink: "https://x.invalid/my-lessons",
        unsubscribeLink: "https://x.invalid/unsubscribe?token=t",
      },
    },
    "Mon, Mar 11, 4:00 PM · 60 min · Online",
  ],
  [
    {
      options,
      template: billEmail.template,
      variables: {
        displayName: "Pat",
        heading: "Invoice #12",
        intro: "here is your invoice.",
        amountDue: "$70.00",
        rows: [{ description: "90-minute lesson", amount: "$90.00" }],
        billLink: "https://x.invalid/magic-login?token=t&redirect=%2Fbills%2F1",
      },
    },
    "90-minute lesson: $90.00",
  ],
  [
    {
      options,
      template: betaApplication.template,
      variables: {
        name: "Beta Studio",
        email: "beta@example.invalid",
        instruments: "drums, bass",
        studentCount: "14",
        teacherCount: "3 teachers",
        currentTools: "a paper calendar",
      },
    },
    "a paper calendar",
  ],
];

layer(
  EmailDeliveryLive.pipe(
    Layer.provideMerge(Mailer.layerCapture),
    Layer.provideMerge(MailCapture.layer),
    Layer.provideMerge(NodeServices.layer),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
  ),
  { excludeTestServices: true },
)("the app's mail kinds", (it) => {
  it.effect("render through the app's templates with the variables its enqueuers send", () =>
    Effect.gen(function* () {
      const { send } = yield* EmailDelivery;
      yield* Effect.forEach(jobs, ([job]) => send(job));
      const delivered = yield* MailCapture.use((capture) => capture.sent);
      expect(delivered.map((mail) => mail.text)).toEqual(
        jobs.map(([, expected]) => expect.stringContaining(expected)),
      );
    }),
  );

  // An unticked method's link is empty; a button for it would carry href="".
  it.effect("leave out the reply button of a method the visitor did not tick", () =>
    Effect.gen(function* () {
      const { send } = yield* EmailDelivery;
      yield* send(contactJob({ callLink: "" }));
      const delivered = yield* MailCapture.use((capture) => capture.sent);
      const html = delivered.at(-1)?.html ?? "";
      expect(html).toContain("action=text");
      expect(html).not.toContain('href=""');
    }),
  );

  // A message body is the sender's own text, so it must not become markup in the email.
  it.effect("escape message bodies and count the unread messages left out", () =>
    Effect.gen(function* () {
      const { send } = yield* EmailDelivery;
      yield* send({
        options,
        template: unreadMessages.template,
        variables: {
          displayName: "Pat",
          rows: [{ from: "Dan", to: "", sentAt: "now", body: "<img src=x onerror=alert(1)>" }],
          earlier: 3,
          messagesLink: "https://x.invalid/messages",
          unsubscribeLink: "https://x.invalid/unsubscribe?token=t",
        },
      });
      const delivered = yield* MailCapture.use((capture) => capture.sent);
      const mail = delivered.at(-1);
      expect(mail?.html).toContain("&lt;img src=x");
      expect(mail?.html).not.toContain("<img src=x");
      expect(mail?.text).toContain("3 earlier unread messages");
      expect(mail?.text).not.toContain(" to ");
    }),
  );

  it.effect("escape variables in the HTML", () =>
    Effect.gen(function* () {
      const { send } = yield* EmailDelivery;
      yield* send(contactJob({ name: "<script>x</script>" }));
      const delivered = yield* MailCapture.use((capture) => capture.sent);
      const html = delivered.at(-1)?.html ?? "";
      expect(html).toContain("&lt;script&gt;");
      expect(html).not.toContain("<script>x");
    }),
  );
});
