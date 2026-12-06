import { errorMessage } from "@danielfgray/stompbox/http/client";

/** The fixed text stompbox's reader answers with when the failure carries no message. */
const transportFallback = "The request could not be completed. Try again.";

/**
 * The message a failed API call shows, or the caller's fallback for a failure
 * that carries no message (a transport failure, a form field's own text). A
 * caller that matches one refusal specially reads its `_tag` first.
 */
export function getErrorMessage(error: unknown, fallback = "Something went wrong"): string {
  const message = errorMessage(error);
  return message === transportFallback ? fallback : message;
}
