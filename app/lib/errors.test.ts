import { describe, expect, it } from "vitest";
import { Conflict, InternalError, NotFound, Unauthorized } from "@danielfgray/stompbox/http";
import { Denied, Locked, TooManyRequests } from "../../shared/api/errors.js";
import { getErrorMessage } from "./errors.js";

describe("getErrorMessage", () => {
  it.each([
    new Denied({ message: "bad request" }),
    new Unauthorized({ message: "unauthorized" }),
    new Conflict({ message: "conflict", reason: "related_data" }),
    new Locked({ message: "locked" }),
    new TooManyRequests({ message: "too many requests" }),
    new NotFound({ message: "not found" }),
  ])("shows a tagged failure's own message ($_tag)", (error) => {
    expect(getErrorMessage(error)).toBe(error.message);
  });

  it("shows the internal error's message with its trace id", () => {
    const error = new InternalError({
      message: "Something went wrong on our side.",
      traceId: "t1",
    });
    expect(getErrorMessage(error)).toBe("Something went wrong on our side. (reference: t1)");
  });

  it("uses the message from a plain Error", () => {
    expect(getErrorMessage(new Error("network unavailable"))).toBe("network unavailable");
  });

  it("uses the provided fallback for a failure that carries no message", () => {
    expect(getErrorMessage({ reason: "unknown" }, "Try again later")).toBe("Try again later");
  });
});
