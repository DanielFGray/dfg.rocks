import { Effect, Config, Context, Layer, Option } from "effect";
import { makeAddJob } from "../addJob.js";
import type { ContactPayload } from "../../shared/api/public.js";
import { OwnerPool } from "@danielfgray/stompbox/visitor";
import { runnerOn, toDatabaseError } from "@danielfgray/stompbox/db";
import { Geolocation, type GeoLocation } from "./geolocation.js";
import { Forbidden } from "@danielfgray/stompbox/http";
import { Denied } from "../../shared/api/errors.js";
import type { DB } from "../../generated/db.js";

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
      submitContact: Effect.fn("submitContact")(function* (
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
            yield* owner.exec(
              (k) =>
                k
                  .insertInto("app_public.contact_submissions")
                  .values({
                    name: values.name,
                    email: values.email,
                    phone: values.phone ?? null,
                    instrument: values.instrument,
                    format: values.format,
                    message: values.message ?? "",
                    ip_address: Option.getOrNull(ip),
                    location_country: locationField(location, "country"),
                    location_region: locationField(location, "region"),
                    location_city: locationField(location, "city"),
                    spam_reason: spamReason,
                  }),
            );
            if (spamReason) return;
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
                instrument: values.instrument,
                format: values.format,
                message: values.message ?? "",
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

