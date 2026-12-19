import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { Schema as S } from "effect";
import { Session } from "./guards.js";
import { SuccessResponse } from "../schemas.js";
import { NoticeKind, NoticeSetting } from "../notices.js";

/** The signed-in user's notice settings: every kind by every channel, on unless turned off. */
export const noticesGroup = HttpApiGroup.make("notices")
  .add(
    HttpApiEndpoint.get("myNoticeSettings", "/me/notices", {
      success: S.Array(NoticeSetting),
    }),
  )
  .add(
    HttpApiEndpoint.put("setMyNoticeSetting", "/me/notices", {
      payload: NoticeSetting,
      success: NoticeSetting,
    }),
  )
  .middleware(Session)
  .prefix("/api");

/** The link in a notice email that turns that kind of email off. */
export const UnsubscribeQuery = S.Struct({
  user: S.String.pipe(S.check(S.isUUID())),
  kind: NoticeKind,
  // Only an email carries an unsubscribe link.
  channel: S.Literal("email"),
  token: S.String.pipe(S.check(S.isNonEmpty())),
});
export type UnsubscribeQuery = typeof UnsubscribeQuery.Type;

/**
 * Turns off one kind of notice without sign-in. The unsubscribe page posts here, and so does a
 * mailbox provider's one-click unsubscribe (RFC 8058): it sends the email's List-Unsubscribe URL a
 * form body and no session or CSRF header, so the endpoint reads only the URL's query.
 */
export const noticesPublicGroup = HttpApiGroup.make("noticesPublic")
  .add(
    HttpApiEndpoint.post("unsubscribe", "/notices/unsubscribe", {
      query: UnsubscribeQuery,
      success: SuccessResponse,
    }),
  )
  .prefix("/api");
