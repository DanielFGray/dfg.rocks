import { Schema } from "effect";
import { isHttpClientError } from "effect/http/HttpClientError";
import { errorMessage } from "@danielfgray/stompbox/http/client";

const HasMessage = Schema.Struct({ message: Schema.String });

/**
 * The message a failed API call shows, or the caller's fallback for a failure
 * that carries no message (a transport failure, a form field's own text). A
 * caller that matches one refusal specially reads its `_tag` first.
 */
export function getErrorMessage(error: unknown, fallback = "Something went wrong"): string {
  // Decided here, not by comparing the reader's output: a refusal may carry the same text.
  if (isHttpClientError(error) || !Schema.is(HasMessage)(error)) return fallback;
  return errorMessage(error);
}
