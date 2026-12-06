import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpRouter from "effect/http/HttpRouter";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as Etag from "effect/http/Etag";
import { Cause, Effect, Exit, Layer, Option, Schema as S } from "effect";
import { describe, expect, it } from "@effect/vitest";
import { DatabaseError, isDatabaseError } from "@danielfgray/stompbox/db";
import { FailureBoundaryLayer } from "@danielfgray/stompbox/http/server";
import { FailureBoundary } from "../../shared/api/failureBoundary.js";
import { Denied, Locked } from "../../shared/api/errors.js";
import { toHttpError } from "../dbErrors.js";

/** A DatabaseError carrying the report a refused statement produced. */
const databaseError = (code: string, message: string, constraint?: string) =>
  new DatabaseError({
    message: `[${code}] ${message}`,
    report: Option.some({
      code,
      message,
      detail: Option.none(),
      hint: Option.none(),
      constraint: Option.fromNullishOr(constraint),
    }),
    cause: new Error("refused"),
  });

describe("toHttpError", () => {
  it.effect("answers a custom code with the text its SQL wrote", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        toHttpError(databaseError("LOCKD", "Account locked -- too many failed attempts")),
      );
      expect(error).toBeInstanceOf(Locked);
      expect(error).toMatchObject({
        _tag: "Locked",
        message: "Account locked -- too many failed attempts",
      });
    }),
  );

  it.effect("maps every custom code to its class and status", () =>
    Effect.gen(function* () {
      const cases = [
        { code: "WEAKP", tag: "Denied", status: 400, reason: undefined },
        { code: "OWNER", tag: "Denied", status: 400, reason: undefined },
        { code: "DNIED", tag: "Denied", status: 400, reason: undefined },
        { code: "NTFND", tag: "NotFound", status: 404, reason: undefined },
        { code: "BLCNT", tag: "Conflict", status: 409, reason: "related_data" },
        { code: "EMTKN", tag: "Conflict", status: 409, reason: "already_exists" },
      ];
      for (const expected of cases) {
        const error = yield* Effect.flip(
          toHttpError(databaseError(expected.code, "the SQL's message")),
        );
        expect(error._tag).toBe(expected.tag);
        expect(error).toMatchObject({
          message: "the SQL's message",
          ...(expected.reason ? { reason: expected.reason } : {}),
        });
      }
    }),
  );

  it.effect("answers an unmapped report with a defect, so the boundary answers 500", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        toHttpError(databaseError("ZZ001", "relation secret_table is broken")),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        // The unmapped report is a defect, not a typed failure.
        expect(Cause.hasDies(exit.cause)).toBe(true);
        expect(Cause.findErrorOption(exit.cause)._tag).toBe("None");
      }
    }),
  );

  it.effect("answers a unique violation a user can hit with the standard conflict", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        toHttpError(
          databaseError(
            "23505",
            "duplicate key value violates unique constraint",
            "users_username_key",
          ),
        ),
      );
      expect(error._tag).toBe("Conflict");
      expect(error).toMatchObject({ reason: "already_exists" });
    }),
  );

  it.effect("answers a unique violation on an unmapped constraint the same way", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        toHttpError(databaseError("23505", "duplicate key", "unknown_key")),
      );
      expect(error._tag).toBe("Conflict");
    }),
  );

  it.effect("answers a row-level-security refusal with 403", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        toHttpError(databaseError("42501", "new row violates row-level security policy")),
      );
      expect(error._tag).toBe("Forbidden");
    }),
  );
});

describe("FailureBoundary status encoding", () => {
  const refusals = [
    { path: "/deny", status: 400, tag: "Denied", message: "no" },
    { path: "/lock", status: 423, tag: "Locked", message: "locked" },
  ];

  const ProbeApi = HttpApi.make("probe").add(
    HttpApiGroup.make("probe")
      .add(
        HttpApiEndpoint.get("deny", "/deny", {
          success: S.Struct({}),
          error: [Denied, Locked],
        }),
      )
      .add(
        HttpApiEndpoint.get("lock", "/lock", {
          success: S.Struct({}),
          error: [Denied, Locked],
        }),
      ),
  );

  const apiLayer = HttpApiBuilder.layer(ProbeApi).pipe(
    Layer.provide(
      HttpApiBuilder.group(ProbeApi, "probe", (handlers) =>
        handlers
          .handle("deny", () => Effect.fail(new Denied({ message: "no" })))
          .handle("lock", () => Effect.fail(new Locked({ message: "locked" }))),
      ),
    ),
    Layer.provide(FailureBoundaryLayer.make(FailureBoundary, toHttpError)),
    Layer.provide(
      Layer.mergeAll(NodeHttpPlatform.layer, NodeFileSystem.layer, NodePath.layer, Etag.layer),
    ),
  );

  it("serves each refusal with its own status and wire body", async () => {
    const { dispose, handler } = HttpRouter.toWebHandler(apiLayer, { disableLogger: true });
    try {
      for (const refusal of refusals) {
        const response = await handler(new Request(`http://localhost${refusal.path}`));
        expect(response.status).toBe(refusal.status);
        const body = (await response.json()) as { _tag?: string; message?: string };
        expect(body._tag).toBe(refusal.tag);
        expect(body.message).toBe(refusal.message);
      }
    } finally {
      await dispose();
    }
  });
});
