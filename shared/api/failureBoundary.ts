import { boundaryErrors } from "@danielfgray/stompbox/http";
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware";
import {
  BadGateway,
  BillNotFoundError,
  CreditNotFoundError,
  CrossPayerError,
  Denied,
  InvalidStateError,
  Locked,
  PaymentNotFoundError,
  PayloadTooLarge,
  RateLimitError,
  RefundExceedsPaymentError,
  TooManyRequests,
  ValidationError,
} from "./errors.js";

/**
 * Every class an endpoint of the contract may answer: stompbox's boundary classes and the app's own
 * refusals. The server's wrappers test a failure against this same list.
 */
export const failureBoundaryErrors = [
  ...boundaryErrors,
  BadGateway,
  BillNotFoundError,
  CreditNotFoundError,
  CrossPayerError,
  Denied,
  InvalidStateError,
  Locked,
  PaymentNotFoundError,
  PayloadTooLarge,
  RateLimitError,
  RefundExceedsPaymentError,
  TooManyRequests,
  ValidationError,
] as const;

/**
 * Wraps every endpoint of the contract, so it declares the errors any endpoint
 * can answer. The server's implementation is `FailureBoundaryLayer.make`
 * (server/runtime.ts). Added last on the contract, so it wraps every other
 * middleware of the endpoints too.
 */
export class FailureBoundary extends HttpApiMiddleware.Service<FailureBoundary>()(
  "dfg/FailureBoundary",
  { error: failureBoundaryErrors },
) {}
