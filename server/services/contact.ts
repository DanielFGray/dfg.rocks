import { Effect, Config, Context, Layer, Option, Schema } from "effect";
import { makeAddJob } from "../addJob.js";
import type { ContactPayload } from "../../shared/api/public.js";
import { OwnerPool } from "../pools.js";
import { runnerOn, toDatabaseError } from "@danielfgray/stompbox/db";
import { Geolocation, type GeoLocation } from "./geolocation.js";
import { Forbidden } from "@danielfgray/stompbox/http";
import { Denied } from "../../shared/api/errors.js";
import type { DB } from "../../generated/db.js";
import type { ContactMethod } from "../../shared/contactOptions.js";
import {
  type InboxAction,
  inboxPath,
  replyLink,
  trialCalendarLink,
} from "../../shared/contactLinks.js";

/** The site's contact form. */
export class Contact extends Context.Service<Contact>()("dfg-rocks/contact", {
  make: Effect.gen(function* () {
    // The pool is bound here, so the service's methods stay free of
    // OwnerPool in their context: the public handler calls them where no pool
    // is provided.
    const pool = yield* OwnerPool;
    const owner = runnerOn<DB, never>(Effect.succeed(pool));
    const addJob = makeAddJob(pool);
    const inOwnerTransaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      pool.withTransaction(effect).pipe(toDatabaseError);
    const geolocation = yield* Geolocation;
    const adminEmail = yield* Config.NonEmptyString("ADMIN_EMAIL");
    const rootUrl = Config.NonEmptyString("VITE_ROOT_URL");
    return {
      /**
       * Saves a submission and queues its notification email. Refuses a filled honeypot field, and
       * a visitor located outside Texas. A visitor whose location is unknown (no address, or the
       * lookup failed) is accepted, so a lead is not lost while the lookup service is down.
       *
       * An address that ip-api.com marks as both proxy and hosting is spam: the row is saved with a
       * spam reason, no email is queued, and the caller sees success like any other visitor. Either
       * flag alone is not enough: Apple Private Relay sets one of them for real iPhone users.
       */
      submitContact: Effect.fn("Contact.submitContact")(function* (
        values: typeof ContactPayload.Type,
        ip: Option.Option<string>,
      ) {
        // A refusal saves no row, so the log is the only record of what the checks block.
        if (values.website) {
          yield* Effect.logInfo("Contact refused: honeypot filled", { ip: Option.getOrNull(ip) });
          return yield* new Denied({ message: "Invalid submission" });
        }
        const location = yield* Option.match(ip, {
          onNone: () => Effect.succeedNone,
          onSome: geolocation.lookupIp,
        });
        if (Option.exists(location, (found) => found.country !== "US" || found.region !== "TX")) {
          yield* Effect.logInfo("Contact refused: outside Texas", {
            ip: Option.getOrNull(ip),
            location: Option.getOrNull(location),
          });
          return yield* new Forbidden({
            message:
              "Sorry, I only accept lesson inquiries from the Houston / Galveston area in Texas. If you're outside Texas, I hope you find a great teacher near you!",
            reason: "access_denied",
          });
        }
        const spamReason = Option.exists(location, (found) => found.proxy && found.hosting)
          ? "proxy"
          : null;
        if (spamReason) {
          yield* Effect.logInfo("Contact saved as spam", {
            ip: Option.getOrNull(ip),
            spamReason,
          });
        }
        // One transaction: the submission and its notification email exist together or not at all.
        yield* inOwnerTransaction(
          Effect.gen(function* () {
            const { id } = yield* owner.one(SavedSubmission, (k) =>
              k
                .insertInto("app_public.contact_submissions")
                .values({
                  name: values.name,
                  email: values.email,
                  phone: values.phone ?? null,
                  contact_methods: [...values.contact_methods],
                  instrument: values.instrument,
                  format: values.format,
                  message: values.message ?? "",
                  ip_address: Option.getOrNull(ip),
                  location_country: locationField(location, "country"),
                  location_region: locationField(location, "region"),
                  location_city: locationField(location, "city"),
                  spam_reason: spamReason,
                })
                .returning("id"),
            );
            if (spamReason) return;
            // A missing root URL is a broken deploy, not a refusal the visitor can fix.
            const root = yield* rootUrl.pipe(Effect.orDie);
            const inbox = (action?: InboxAction) => new URL(inboxPath(id, action), root).href;
            const ticked = (method: ContactMethod, link: string) =>
              values.contact_methods.includes(method) ? link : "";
            yield* addJob("send_email", {
              options: {
                to: adminEmail,
                subject: `New contact: ${values.name} (${values.instrument})`,
              },
              template: "contact_submission.mjml",
              variables: {
                name: values.name,
                email: values.email,
                phone: values.phone ?? "",
                contactMethods: values.contact_methods.join(", "),
                instrument: values.instrument,
                format: values.format,
                message: values.message ?? "",
                // Gmail drops sms: links and breaks tel: on iOS, so a call or a text opens the
                // submission in the inbox, whose row holds the tel: and sms: links.
                replyEmailLink: ticked("email", replyLink(values, "email")),
                callLink: ticked("call", inbox("call")),
                textLink: ticked("text", inbox("text")),
                inviteLink: inbox("invite"),
                inboxLink: inbox(),
                calendarLink: trialCalendarLink(values),
              },
            });
          }),
        );
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(Geolocation.layer));
}

/** The saved submission's id, which the notification's links name. */
const SavedSubmission = Schema.Struct({ id: Schema.String });

/** One field of a found location; null when the location is unknown or the field is empty. */
const locationField = (
  location: Option.Option<GeoLocation>,
  field: "country" | "region" | "city",
) =>
  Option.getOrNull(
    Option.filter(
      Option.map(location, (found) => found[field]),
      (value) => value !== "",
    ),
  );
