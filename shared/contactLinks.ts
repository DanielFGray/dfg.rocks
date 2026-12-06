/**
 * The links that answer a contact-form submission: a prefilled reply by each method the visitor
 * ticked, a Google Calendar event for a trial, and the submission's place in the admin inbox.
 * The inbox rows and the admin's notification email both build their links here.
 */
import type { ContactMethod } from "./contactOptions.js";

/** The fields of a submission that its links read. */
export type ContactLead = Readonly<{
  name: string;
  email: string;
  phone?: string | null | undefined;
  instrument: string;
  contact_methods: ReadonlyArray<ContactMethod>;
}>;

/** What a link from the email asks the inbox to open for one submission. */
export const inboxActions = ["invite", "call", "text"] as const;
export type InboxAction = (typeof inboxActions)[number];

/**
 * The methods to offer for a submission. A row saved before the form asked has none, so it offers
 * every method its fields allow: email always, call and text when it has a phone.
 */
export const offeredMethods = (lead: ContactLead): ReadonlyArray<ContactMethod> =>
  lead.contact_methods.length > 0
    ? lead.contact_methods
    : lead.phone
      ? ["email", "call", "text"]
      : ["email"];

/** A prefilled reply by one method: mailto with a draft, tel, or sms with a draft. */
export const replyLink = (lead: ContactLead, method: ContactMethod): string => {
  const phone = dialable(lead.phone ?? "");
  switch (method) {
    case "email":
      return `mailto:${lead.email}?${query({
        subject: `Your ${lessonWord(lead.instrument)} lesson inquiry`,
        body: `Hi ${firstName(lead.name)},\n\nThanks for reaching out about ${lessonWord(lead.instrument)} lessons! `,
      })}`;
    case "call":
      return `tel:${phone}`;
    case "text":
      // `?&body=` is the form both iOS and Android Messages read.
      return `sms:${phone}?&${query({
        body: `Hi ${firstName(lead.name)}! Thanks for reaching out about ${lessonWord(lead.instrument)} lessons. `,
      })}`;
  }
};

/** A new Google Calendar event for a trial lesson; the admin picks the time. */
export const trialCalendarLink = (lead: ContactLead): string =>
  `https://calendar.google.com/calendar/render?${query({
    action: "TEMPLATE",
    text: `Trial: ${lead.name} (${lead.instrument})`,
    details: [
      `Email: ${lead.email}`,
      lead.phone ? `Phone: ${lead.phone}` : "",
      `Contact by: ${offeredMethods(lead).join(", ")}`,
    ]
      .filter((line) => line !== "")
      .join("\n"),
  })}`;

/** The submission's row in the admin inbox, opening `action` when given. No personal data. */
export const inboxPath = (id: string, action?: InboxAction): string =>
  `/submissions?${query(action ? { id, action } : { id })}`;

const lessonWords: Readonly<Record<string, string>> = {
  drums: "drum",
  guitar: "guitar",
  piano: "piano",
};
const lessonWord = (instrument: string) => lessonWords[instrument] ?? "music";

const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? name;

/** A US number with its country code, as tel: and sms: dial it; any other number as typed. */
const dialable = (phone: string) => {
  const digits = phone.replace(/\D/g, "");
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return phone.trim();
};

/** Percent-encodes with %20 for spaces: mail and SMS apps show a `+` from URLSearchParams as is. */
const query = (params: Readonly<Record<string, string>>) =>
  Object.entries(params)
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
    .join("&");
