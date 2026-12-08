import { Config, Context, Effect, Layer, Option, Schema as S } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { sql } from "kysely";
import * as webpush from "web-push";
import { runnerOn } from "@danielfgray/stompbox/db";
import { OwnerPool } from "../pools.js";
import type { DB } from "../../generated/db.js";
import type { NoticeKind } from "../../shared/notices.js";
import type { PushSubscriptionJson, TabFocus } from "../../shared/api/push.js";
import { Denied } from "../../shared/api/errors.js";
import { Notices } from "./notices.js";
import packageJson from "../../package.json" with { type: "json" };

/** What the service worker (public/sw.js) shows: one notification, which opens `path`. */
export type PushNotice = {
  readonly title: string;
  readonly body: string;
  /** A browser shows one notification per tag, so a second push of the same thing replaces it. */
  readonly tag: string;
  readonly path: string;
};

/** How long a focus report lasts. A focused tab renews it every minute (app/lib/push.ts). */
const focusLease = "90 seconds";

/** How long a push service keeps a push for a device that is offline. */
const pushTtlSeconds = 24 * 60 * 60;

/**
 * Browser push: the site's VAPID key, each browser's subscription, which tab has focus, and the
 * one way to push a notice to a user. See docs/design/notices.md, "Browser push".
 */
export class Push extends Context.Service<Push>()("dfg-rocks/push", {
  make: Effect.gen(function* () {
    // The pool and client are bound here, so the methods stay free of them in their context.
    const owner = runnerOn<DB, never>(Effect.succeed(yield* OwnerPool));
    const http = yield* HttpClient.HttpClient;
    const notices = yield* Notices;
    const siteUrl = Config.NonEmptyString("VITE_ROOT_URL").pipe(
      Effect.orDie,
      Effect.map((root) => new URL(root).origin),
    );

    /** This site's key pair, made on first use. */
    const siteKey = Effect.fn("Push.siteKey")(function* () {
      const site = yield* siteUrl;
      const existing = yield* owner.maybe(Key, (k) =>
        k
          .selectFrom("app_private.push_keys")
          .select(["site_url", "public_key", "private_key"])
          .where("site_url", "=", site),
      );
      if (Option.isSome(existing)) return existing.value;
      const made = webpush.generateVAPIDKeys();
      // Two first requests may race: the loser's pair is dropped and both read the winner's.
      yield* owner.exec((k) =>
        k
          .insertInto("app_private.push_keys")
          .values({ site_url: site, public_key: made.publicKey, private_key: made.privateKey })
          .onConflict((oc) => oc.column("site_url").doNothing()),
      );
      return yield* owner.one(Key, (k) =>
        k
          .selectFrom("app_private.push_keys")
          .select(["site_url", "public_key", "private_key"])
          .where("site_url", "=", site),
      );
    });

    /** Posts one push to one browser. A gone subscription is deleted; other failures are logged. */
    const deliver = Effect.fn("Push.deliver")(function* (target: Target, notice: PushNotice) {
      const host = new URL(target.endpoint).host;
      if (!isPushServiceUrl(target.endpoint)) {
        return yield* Effect.logWarning("Push skipped: not a known push service", { host });
      }
      const built = yield* Effect.try(() =>
        webpush.generateRequestDetails(
          { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
          JSON.stringify(notice),
          {
            vapidDetails: {
              subject: vapidSubject(target.site_url),
              publicKey: target.public_key,
              privateKey: target.private_key,
            },
            TTL: pushTtlSeconds,
            urgency: "high",
          },
        ),
      ).pipe(Effect.option);
      // Only a subscription whose device keys the library cannot use fails here.
      if (Option.isNone(built)) {
        return yield* Effect.logWarning("Push skipped: the subscription's keys are not usable", {
          host,
        });
      }
      const details = built.value;
      const headers = Object.fromEntries(
        Object.entries(details.headers)
          // The client sets the body's length and type itself.
          .filter(([name]) => !/^content-(length|type)$/i.test(name))
          .map(([name, value]) => [name, String(value)]),
      );
      const request = HttpClientRequest.post(details.endpoint).pipe(
        HttpClientRequest.setHeaders(headers),
        HttpClientRequest.bodyUint8Array(details.body, "application/octet-stream"),
      );
      const response = yield* http.execute(request).pipe(
        // The address was checked, not where it might redirect to.
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.option,
      );
      if (Option.isNone(response)) {
        return yield* Effect.logWarning("Push failed: no answer from the push service", { host });
      }
      const { status } = response.value;
      if (status === 404 || status === 410) {
        yield* owner.exec((k) =>
          k.deleteFrom("app_private.push_subscriptions").where("endpoint", "=", target.endpoint),
        );
      } else if (status < 200 || status >= 300) {
        yield* Effect.logWarning("Push refused by the push service", { host, status });
      }
    });

    return {
      /** The public key a browser subscribes with. */
      publicKey: Effect.fn("Push.publicKey")(function* () {
        return (yield* siteKey()).public_key;
      }),

      /**
       * Stores the browser's subscription for `sessionId`. A browser sends it again on each load,
       * so an address another user's session held moves to the one signed in now.
       */
      saveSubscription: Effect.fn("Push.saveSubscription")(function* (
        sessionId: string,
        subscription: PushSubscriptionJson,
      ) {
        if (!isPushServiceUrl(subscription.endpoint)) {
          return yield* new Denied({ message: "This browser's push service is not supported." });
        }
        const key = yield* siteKey();
        const row = {
          session_id: sessionId,
          site_url: key.site_url,
          p256dh: subscription.keys.p256dh,
          auth: subscription.keys.auth,
        };
        yield* owner.exec((k) =>
          k
            .insertInto("app_private.push_subscriptions")
            .values({ endpoint: subscription.endpoint, ...row })
            .onConflict((oc) =>
              oc.column("endpoint").doUpdateSet({ ...row, updated_at: sql`now()` }),
            ),
        );
      }),

      /** Forgets the browser's subscription, when it belongs to `sessionId`. */
      deleteSubscription: Effect.fn("Push.deleteSubscription")(function* (
        sessionId: string,
        endpoint: string,
      ) {
        yield* owner.exec((k) =>
          k
            .deleteFrom("app_private.push_subscriptions")
            .where("endpoint", "=", endpoint)
            .where("session_id", "=", sessionId),
        );
      }),

      /**
       * Records that a tab of `sessionId` gained or lost focus. Losing it clears the session's focus
       * only when that tab held it, so a late report from a tab left behind does not clear the
       * focus of the tab the user moved to.
       */
      reportFocus: Effect.fn("Push.reportFocus")(function* (sessionId: string, focus: TabFocus) {
        yield* owner.exec((k) =>
          focus.focused
            ? k
                .updateTable("app_private.sessions")
                .set({
                  focused_tab: focus.tab,
                  focused_until: sql`now() + ${focusLease}::interval`,
                })
                .where("id", "=", sessionId)
            : k
                .updateTable("app_private.sessions")
                .set({ focused_tab: null, focused_until: null })
                .where("id", "=", sessionId)
                .where("focused_tab", "=", focus.tab),
        );
      }),

      /**
       * Pushes `notice` to each browser of `userId` that turned push on, when the user gets `kind`
       * by push and has no focused tab. It holds no transaction while it posts, and a failed post
       * is logged rather than raised, so a retry never pushes the other browsers twice.
       */
      send: Effect.fn("Push.send")(function* (userId: string, kind: NoticeKind, notice: PushNotice) {
        if (!(yield* notices.isOn(userId, kind, "push"))) return;
        const focused = yield* owner.maybe(S.Struct({ id: S.String }), (k) =>
          k
            .selectFrom("app_private.sessions")
            .select("id")
            .where("user_id", "=", userId)
            .where(sql<boolean>`focused_until > now()`)
            .limit(1),
        );
        if (Option.isSome(focused)) return;
        const site = yield* siteUrl;
        const targets = yield* owner.all(Target, (k) =>
          k
            .selectFrom("app_private.push_subscriptions as subscription")
            .innerJoin("app_private.sessions as session", "session.id", "subscription.session_id")
            .innerJoin("app_private.push_keys as key", "key.site_url", "subscription.site_url")
            .select([
              "subscription.endpoint",
              "subscription.p256dh",
              "subscription.auth",
              "key.site_url",
              "key.public_key",
              "key.private_key",
            ])
            .where("session.user_id", "=", userId)
            .where(sql<boolean>`session.expires_at > now()`)
            .where("subscription.site_url", "=", site),
        );
        yield* Effect.forEach(targets, (target) => deliver(target, notice), {
          concurrency: 4,
          discard: true,
        });
      }),
    };
  }),
}) {
  /** Needs an HttpClient: the application's fetch client, or a fake in tests. */
  static readonly layer = Layer.effect(this, this.make);
}

const Key = S.Struct({ site_url: S.String, public_key: S.String, private_key: S.String });

const Target = S.Struct({
  endpoint: S.String,
  p256dh: S.String,
  auth: S.String,
  site_url: S.String,
  public_key: S.String,
  private_key: S.String,
});
type Target = typeof Target.Type;

/**
 * The push services of the browsers the site supports, from each vendor's notes on which hosts a
 * sender must reach: Apple (*.push.apple.com), Google (fcm.googleapis.com), Mozilla
 * (push.services.mozilla.com) and Microsoft (*.notify.windows.com). An open-source Chromium build
 * was seen to subscribe at Google's jmt17.google.com, which accepted the same requests. The server
 * posts only to these, so a subscription cannot make it send a request anywhere else.
 */
const pushServiceHosts = [
  /\.push\.apple\.com$/,
  /^fcm\.googleapis\.com$/,
  /^jmt17\.google\.com$/,
  /(^|\.)push\.services\.mozilla\.com$/,
  /\.notify\.windows\.com$/,
];

/**
 * The contact a push service sees with each push: the site's URL, which Apple requires to be a real
 * public https URL. A local server is plain http, which push services refuse as a contact, so it
 * gives the site's mail address instead.
 */
const vapidSubject = (site: string): string =>
  new URL(site).protocol === "https:" ? site : `mailto:${packageJson.fromEmail}`;

const isPushServiceUrl = (endpoint: string): boolean => {
  if (!URL.canParse(endpoint)) return false;
  const url = new URL(endpoint);
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    pushServiceHosts.some((host) => host.test(url.hostname))
  );
};
