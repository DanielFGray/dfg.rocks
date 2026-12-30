import { DatabaseAnswers } from "@danielfgray/stompbox/http/server";
import { Conflict, NotFound } from "@danielfgray/stompbox/http";
import { Denied, Locked } from "../shared/api/errors.js";

/**
 * What a database refusal means to a client. `codes` are the custom SQLSTATEs
 * that the SQL functions in migrations/ raise; their messages are written for
 * users and pass through. Standard codes are answered by stompbox with fixed
 * text; a unique constraint a user can hit gets its own answer in
 * `constraints` when its generic one does not fit.
 */
export const toHttpError = DatabaseAnswers.make({
  codes: {
    /** Account locked after too many failed sign-in or reset attempts. */
    LOCKD: (message) => new Locked({ message }),
    /** A well-formed request a business rule refuses. */
    WEAKP: (message) => new Denied({ message }),
    OWNER: (message) => new Denied({ message }),
    NTFND: (message) => new NotFound({ message }),
    DNIED: (message) => new Denied({ message }),
    /** A family's members block the request, so it is a conflict. */
    BLCNT: (message) => new Conflict({ message, reason: "related_data" }),
    /** Another account already uses the email address. */
    EMTKN: (message) => new Conflict({ message, reason: "already_exists" }),
    /** The account is already in the family it was added or invited to. */
    ISMBR: (message) => new Conflict({ message, reason: "already_exists" }),
  },
  constraints: {},
});
