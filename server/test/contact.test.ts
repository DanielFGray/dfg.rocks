import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Option, Schema } from "effect";
import { sql } from "kysely";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { databaseLayer } from "../databaseLayer.js";
import { ownerDb } from "@danielfgray/stompbox/visitor";
import type { DB } from "../../generated/db.js";

/** The test's owner queries, on the pool the database layer provides. */
const owner = ownerDb<DB>();
import { InProcessApi } from "../inProcessApi.js";
import { applicationLayer } from "../runtime.js";
import { Contact } from "../services/contact.js";
import { Worker } from "../../worker/worker.js";

const runId = Math.random().toString(36).slice(2, 8);

const submission = (email: string) => ({
  name: "Jane Doe",
  email,
  contact_methods: ["email" as const],
  instrument: "piano" as const,
  format: "in-person" as const,
  message: "Looking for lessons",
});

const savedRow = (email: string) =>
  owner.maybe(
    Schema.Struct({
      ip_address: Schema.NullOr(Schema.String),
      location_country: Schema.NullOr(Schema.String),
      location_region: Schema.NullOr(Schema.String),
      location_city: Schema.NullOr(Schema.String),
    }),
    (k) =>
      k
        .selectFrom("app_public.contact_submissions")
        .select(["ip_address", "location_country", "location_region", "location_city"])
        .where("email", "=", email),
  );

const spamReasonOf = (email: string) =>
  Effect.map(
    owner.all(Schema.Struct({ spam_reason: Schema.NullOr(Schema.String) }), (k) =>
      k
        .selectFrom("app_public.contact_submissions")
        .select("spam_reason")
        .where("email", "=", email),
    ),
    (rows) => rows.map((row) => row.spam_reason),
  );

const emailJobCount = (email: string) =>
  Effect.map(
    owner.maybe(Schema.Struct({ count: Schema.Finite }), (k) =>
      k.selectNoFrom(
        sql<number>`(
            select count(*)::int
              from graphile_worker._private_jobs jobs
              join graphile_worker._private_tasks tasks on tasks.id = jobs.task_id
             where tasks.identifier = 'send_email'
               and jobs.payload -> 'variables' ->> 'email' = ${email}
          )`.as("count"),
      ),
    ),
    Option.match({ onNone: () => undefined, onSome: (row) => row.count }),
  );

// ip-api.com as the Geolocation service sees it, keyed by the looked-up address.
const ipApi = HttpClient.make((request, url) =>
  Effect.succeed(
    HttpClientResponse.fromWeb(
      request,
      url.pathname.endsWith("/198.51.100.20")
        ? Response.json({ status: "success", countryCode: "US", region: "TX", city: "Houston" })
        : url.pathname.endsWith("/198.51.100.50")
          ? Response.json({
              status: "success",
              countryCode: "US",
              region: "TX",
              city: "Dallas",
              proxy: true,
              hosting: true,
            })
          : url.pathname.endsWith("/198.51.100.51")
            ? Response.json({
                status: "success",
                countryCode: "US",
                region: "TX",
                city: "Houston",
                proxy: false,
                hosting: true,
              })
            : url.pathname.endsWith("/198.51.100.30")
              ? Response.json({
                  status: "success",
                  countryCode: "US",
                  region: "CA",
                  city: "Fresno",
                })
              : new Response("quota exceeded", { status: 429 }),
    ),
  ),
);

describe("contact form", () => {
  it.layer(
    Contact.layer.pipe(
      Layer.provide(Layer.succeed(HttpClient.HttpClient, ipApi)),
      Layer.provideMerge(databaseLayer),
    ),
  )("Contact service", (it) => {
    it.effect("saves a visitor located in Texas with their location", () =>
      Effect.gen(function* () {
        const email = `texas_${runId}@example.com`;
        const contact = yield* Contact;
        yield* contact.submitContact(submission(email), Option.some("198.51.100.20"));
        expect(yield* savedRow(email)).toEqual(
          Option.some({
            ip_address: "198.51.100.20",
            location_country: "US",
            location_region: "TX",
            location_city: "Houston",
          }),
        );
      }),
    );

    it.effect("saves the ways the visitor agreed to be contacted", () =>
      Effect.gen(function* () {
        const email = `methods_${runId}@example.com`;
        const contact = yield* Contact;
        yield* contact.submitContact(
          { ...submission(email), phone: "409-555-0100", contact_methods: ["call", "text"] },
          Option.some("198.51.100.20"),
        );
        const rows = yield* owner.all(
          Schema.Struct({ contact_methods: Schema.Array(Schema.String) }),
          (k) =>
            k
              .selectFrom("app_public.contact_submissions")
              .select("contact_methods")
              .where("email", "=", email),
        );
        expect(rows).toEqual([{ contact_methods: ["call", "text"] }]);
      }),
    );

    it.effect("queues a notification whose links open the saved submission", () =>
      Effect.gen(function* () {
        const email = `links_${runId}@example.com`;
        const contact = yield* Contact;
        yield* contact.submitContact(
          { ...submission(email), phone: "409-555-0100", contact_methods: ["call"] },
          Option.some("198.51.100.20"),
        );
        const { id } = yield* owner.one(Schema.Struct({ id: Schema.String }), (k) =>
          k.selectFrom("app_public.contact_submissions").select("id").where("email", "=", email),
        );
        const links = yield* owner.all(
          Schema.Struct({ callLink: Schema.String, textLink: Schema.String }),
          (k) =>
            k.selectNoFrom([
              sql<string>`(select payload -> 'variables' ->> 'callLink' from graphile_worker._private_jobs
                            where payload -> 'variables' ->> 'email' = ${email})`.as("callLink"),
              sql<string>`(select payload -> 'variables' ->> 'textLink' from graphile_worker._private_jobs
                            where payload -> 'variables' ->> 'email' = ${email})`.as("textLink"),
            ]),
        );
        expect(links).toEqual([
          {
            callLink: expect.stringMatching(
              new RegExp(`^https?://[^/]+/submissions\\?id=${id}&action=call$`),
            ),
            textLink: "",
          },
        ]);
      }),
    );

    it.effect("saves a proxy and hosting address as spam and queues no email", () =>
      Effect.gen(function* () {
        const email = `spam_${runId}@example.com`;
        const contact = yield* Contact;
        yield* contact.submitContact(submission(email), Option.some("198.51.100.50"));
        expect(yield* spamReasonOf(email)).toEqual(["proxy"]);
        expect(yield* emailJobCount(email)).toBe(0);
      }),
    );

    // Apple Private Relay sets one of the two flags for real iPhone users.
    it.effect("accepts an address flagged only as hosting, with its email", () =>
      Effect.gen(function* () {
        const email = `relay_${runId}@example.com`;
        const contact = yield* Contact;
        yield* contact.submitContact(submission(email), Option.some("198.51.100.51"));
        expect(yield* spamReasonOf(email)).toEqual([null]);
        expect(yield* emailJobCount(email)).toBe(1);
      }),
    );

    it.effect("refuses a visitor located outside Texas and saves nothing", () =>
      Effect.gen(function* () {
        const email = `california_${runId}@example.com`;
        const contact = yield* Contact;
        const error = yield* contact
          .submitContact(submission(email), Option.some("198.51.100.30"))
          .pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "Forbidden" });
        expect(yield* savedRow(email)).toEqual(Option.none());
      }),
    );

    it.effect("saves a visitor whose location lookup failed, without a location", () =>
      Effect.gen(function* () {
        const email = `unknown_${runId}@example.com`;
        const contact = yield* Contact;
        yield* contact.submitContact(submission(email), Option.some("198.51.100.40"));
        expect(yield* savedRow(email)).toEqual(
          Option.some({
            ip_address: "198.51.100.40",
            location_country: null,
            location_region: null,
            location_city: null,
          }),
        );
      }),
    );

    it.effect("refuses a filled honeypot field", () =>
      Effect.gen(function* () {
        const email = `honeypot_${runId}@example.com`;
        const contact = yield* Contact;
        const error = yield* contact
          .submitContact({ ...submission(email), website: "http://spam.example" }, Option.none())
          .pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "Denied" });
        expect(yield* savedRow(email)).toEqual(Option.none());
      }),
    );
  });

  // The server function's path: the typed client over the API handler in this process.
  it.layer(
    InProcessApi.layer.pipe(
      Layer.provideMerge(Layer.succeed(Worker, { isRunning: Effect.succeed(true) })),
      Layer.provideMerge(applicationLayer),
    ),
  )("in-process API", (it) => {
    it.effect("delivers the visitor's address to /api/contact", () =>
      Effect.gen(function* () {
        const email = `in_process_${runId}@example.com`;
        const inProcess = yield* InProcessApi;
        // A documentation address: ip-api.com has no location for it, so the lookup answers
        // "unknown" whether or not the network is up, and the visitor is accepted.
        const { api } = yield* inProcess.clientFor(
          new Request("http://dfg.test/", { headers: { "x-real-ip": "192.0.2.10" } }),
        );
        yield* api.public.contact({ payload: submission(email) });
        expect(Option.map(yield* savedRow(email), (row) => row.ip_address)).toEqual(
          Option.some("192.0.2.10"),
        );
      }),
    );
  });
});
