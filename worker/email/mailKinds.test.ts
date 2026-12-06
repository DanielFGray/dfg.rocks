import { EmailDelivery, MailCapture, Mailer } from "@danielfgray/stompbox/mail";
import { NodeServices } from "@effect/platform-node";
import { expect, layer } from "@effect/vitest";
import { ConfigProvider, Effect, Layer } from "effect";

import {
  accountActivity,
  accountInvitation,
  contactSubmission,
  deleteAccount,
  EmailDeliveryLive,
  familyInvitation,
  magicLink,
  passwordReset,
  passwordResetUnregistered,
  type QueuedEmail,
  testimonialReminder,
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
      variables: { inviteLink: "https://x.invalid/invite" },
    },
    "https://x.invalid/invite",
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
