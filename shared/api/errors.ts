import { Schema as S } from "effect";

/**
 * The refusals this app answers, one tagged class each. The generic classes
 * (`Conflict`, `Forbidden`, `NotFound`, `Unauthorized`, `ServiceUnavailable`,
 * `InvalidOperation`, `InternalError`) come from `@danielfgray/stompbox/http`;
 * the classes here are the statuses and causes stompbox has no class for. The
 * client tells classes apart by `_tag`.
 */

/** A well-formed request a business rule refuses; the SQL's message passes through. */
export class Denied extends S.TaggedError<Denied, { readonly brand: unique symbol }>()(
  "Denied",
  { message: S.String },
  { httpApiStatus: 400 },
) {}

/** An uploaded file past the platform's size limit. */
export class PayloadTooLarge extends S.TaggedError<
  PayloadTooLarge,
  { readonly brand: unique symbol }
>()("PayloadTooLarge", { message: S.String }, { httpApiStatus: 413 }) {}

/** An account locked after too many failed sign-ins or resets. */
export class Locked extends S.TaggedError<Locked, { readonly brand: unique symbol }>()(
  "Locked",
  { message: S.String },
  { httpApiStatus: 423 },
) {}

/** Too many requests in the rate limit's window. */
export class TooManyRequests extends S.TaggedError<
  TooManyRequests,
  { readonly brand: unique symbol }
>()("TooManyRequests", { message: S.String }, { httpApiStatus: 429 }) {}

/** A third-party service answered unusably; the client may send the request again. */
export class BadGateway extends S.TaggedError<BadGateway, { readonly brand: unique symbol }>()(
  "BadGateway",
  {
    message: S.String,
    /** The upstream HTTP status, when the failure is a non-2xx response. */
    upstreamStatus: S.optional(S.Finite),
  },
  { httpApiStatus: 502 },
) {}

/** Too many requests in one rate limit's window. */
export class RateLimitError extends S.TaggedError<
  RateLimitError,
  { readonly brand: unique symbol }
>()("RateLimitError", { message: S.String }, { httpApiStatus: 429 }) {
  static new() {
    return new RateLimitError({ message: "Too many requests" });
  }
}

/** The billing ledger's own refusals, one tagged class each. */
export class BillNotFoundError extends S.TaggedError<
  BillNotFoundError,
  { readonly brand: unique symbol }
>()("BillNotFoundError", { message: S.String }, { httpApiStatus: 404 }) {}

export class PaymentNotFoundError extends S.TaggedError<
  PaymentNotFoundError,
  { readonly brand: unique symbol }
>()("PaymentNotFoundError", { message: S.String }, { httpApiStatus: 404 }) {}

export class CreditNotFoundError extends S.TaggedError<
  CreditNotFoundError,
  { readonly brand: unique symbol }
>()("CreditNotFoundError", { message: S.String }, { httpApiStatus: 404 }) {}

export class InvalidStateError extends S.TaggedError<
  InvalidStateError,
  { readonly brand: unique symbol }
>()("InvalidStateError", { message: S.String }, { httpApiStatus: 409 }) {}

export class CrossPayerError extends S.TaggedError<
  CrossPayerError,
  { readonly brand: unique symbol }
>()("CrossPayerError", { message: S.String }, { httpApiStatus: 409 }) {}

export class RefundExceedsPaymentError extends S.TaggedError<
  RefundExceedsPaymentError,
  { readonly brand: unique symbol }
>()("RefundExceedsPaymentError", { message: S.String }, { httpApiStatus: 409 }) {}

export class ValidationError extends S.TaggedError<
  ValidationError,
  { readonly brand: unique symbol }
>()("ValidationError", { message: S.String }, { httpApiStatus: 400 }) {}
