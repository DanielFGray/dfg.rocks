import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { Schema as S } from "effect";
import { Csrf, Session } from "./guards.js";
import { SuccessResponse } from "../schemas.js";

/**
 * The address one browser gave for its pushes, as `PushSubscription.toJSON()` writes it. The server
 * posts to it, so it must be https on a known push service (server/services/push.ts).
 */
export const PushSubscriptionJson = S.Struct({
  endpoint: S.String.pipe(S.check(S.isNonEmpty())),
  keys: S.Struct({
    p256dh: S.String.pipe(S.check(S.isNonEmpty())),
    auth: S.String.pipe(S.check(S.isNonEmpty())),
  }),
});
export type PushSubscriptionJson = typeof PushSubscriptionJson.Type;

/** A tab saying it gained or lost focus. `tab` is a random id the tab keeps while it is open. */
export const TabFocus = S.Struct({
  tab: S.String.pipe(S.check(S.isNonEmpty()), S.check(S.isMaxLength(64))),
  focused: S.Boolean,
});
export type TabFocus = typeof TabFocus.Type;

/**
 * Browser push for the signed-in user: the site's public VAPID key a browser subscribes with, the
 * browser's subscription, and focus reports, so the worker skips a push while the user has a
 * focused tab.
 */
export const pushGroup = HttpApiGroup.make("push")
  .add(
    HttpApiEndpoint.get("pushKey", "/push/key", {
      success: S.Struct({ publicKey: S.String }),
    }),
  )
  .add(
    HttpApiEndpoint.put("savePushSubscription", "/push/subscription", {
      payload: PushSubscriptionJson,
      success: SuccessResponse,
    }),
  )
  .add(
    HttpApiEndpoint.post("deletePushSubscription", "/push/subscription/delete", {
      payload: S.Struct({ endpoint: S.String }),
      success: SuccessResponse,
    }),
  )
  .add(
    HttpApiEndpoint.post("reportFocus", "/push/focus", {
      payload: TabFocus,
      success: SuccessResponse,
    }),
  )
  .middleware(Csrf)
  .middleware(Session)
  .prefix("/api");
