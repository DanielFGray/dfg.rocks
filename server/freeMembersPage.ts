import { Effect } from "effect";
import { Forbidden } from "@danielfgray/stompbox/http";
import { userCan } from "../app/lib/capabilities.js";
import type { FreeMember } from "../shared/schemas.js";
import { withAuthContext } from "./visitor.js";
import { Sessions } from "./services/sessions.js";
import { People } from "./services/people.js";

/**
 * The free-members view of the People page: one row per free member, with its matched contact
 * submissions. The submissions are submissions data, which the capability policy gates to
 * "administer": a teacher receives no free-member rows at all, matched or not. Lives on the
 * server, outside the client bundle, and is exported so tests can run it against a real session.
 */
export const loadFreeMembersPage = (token: string | undefined) =>
  Effect.gen(function* () {
    const session = yield* Sessions.use((sessions) => sessions.requireSession(token));
    if (!userCan(session.user, "administer")) {
      return yield* new Forbidden({
        message: "Forbidden",
        reason: "access_denied",
      });
    }
    const members = yield* People.use((people) => people.listFreeMembers()).pipe(
      withAuthContext(session.session.id),
    );
    return { members } satisfies { readonly members: readonly FreeMember[] };
  });
