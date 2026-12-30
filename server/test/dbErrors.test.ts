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
import { DatabaseError } from "@danielfgray/stompbox/db";
import {
  Conflict,
  Forbidden,
  InternalError,
  InvalidOperation,
  NotFound,
  ServiceUnavailable,
  Unauthorized,
} from "@danielfgray/stompbox/http";
import { FailureBoundaryLayer } from "@danielfgray/stompbox/http/server";
import { FailureBoundary } from "../../shared/api/failureBoundary.js";
import {
  BadGateway,
  Denied,
  Locked,
  PayloadTooLarge,
  RateLimitError,
  TooManyRequests,
} from "../../shared/api/errors.js";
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
        { code: "ISMBR", tag: "Conflict", status: 409, reason: "already_exists" },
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

type RefusalError =
  | BadGateway
  | Conflict
  | Denied
  | Forbidden
  | InternalError
  | InvalidOperation
  | Locked
  | NotFound
  | PayloadTooLarge
  | RateLimitError
  | ServiceUnavailable
  | TooManyRequests
  | Unauthorized;

/** Every refusal the probe endpoint can answer, by the name its route parameter uses. */
const refusals: Record<string, () => RefusalError> = {
  invalid: () =>
    new InvalidOperation({
      message: "Some values are not valid.",
      reason: "invalid_input",
      issues: [],
    }),
  denied: () => new Denied({ message: "denied" }),
  unauthorized: () => new Unauthorized({ message: "unauthorized" }),
  forbidden: () => new Forbidden({ message: "forbidden", reason: "access_denied" }),
  notFound: () => new NotFound({ message: "not found" }),
  conflict: () => new Conflict({ message: "conflict", reason: "already_exists" }),
  payloadTooLarge: () => new PayloadTooLarge({ message: "too large" }),
  locked: () => new Locked({ message: "locked" }),
  tooManyRequests: () => new TooManyRequests({ message: "slow down" }),
  rateLimited: () => RateLimitError.new(),
  badGateway: () => new BadGateway({ message: "upstream", upstreamStatus: 500 }),
  serviceUnavailable: () => new ServiceUnavailable({ message: "busy", reason: "busy" }),
  internal: () =>
    new InternalError({ message: "Something went wrong on our side.", traceId: "trace-1" }),
};

/** One row per refusal: its route name, the status it answers, and the tag on its wire body. */
const refusalRows = [
  { kind: "invalid", status: 400, tag: "InvalidOperation" },
  { kind: "denied", status: 400, tag: "Denied" },
  { kind: "unauthorized", status: 401, tag: "Unauthorized" },
  { kind: "forbidden", status: 403, tag: "Forbidden" },
  { kind: "notFound", status: 404, tag: "NotFound" },
  { kind: "conflict", status: 409, tag: "Conflict" },
  { kind: "payloadTooLarge", status: 413, tag: "PayloadTooLarge" },
  { kind: "locked", status: 423, tag: "Locked" },
  { kind: "tooManyRequests", status: 429, tag: "TooManyRequests" },
  { kind: "rateLimited", status: 429, tag: "RateLimitError" },
  { kind: "badGateway", status: 502, tag: "BadGateway" },
  { kind: "serviceUnavailable", status: 503, tag: "ServiceUnavailable" },
  { kind: "internal", status: 500, tag: "InternalError" },
] as const;

/** The custom-code table of `toHttpError`, the standard codes it answers, and an unmapped code. */
const databaseRows = [
  { code: "LOCKD", status: 423, tag: "Locked", allowSqlMessage: true },
  { code: "WEAKP", status: 400, tag: "Denied", allowSqlMessage: true },
  { code: "OWNER", status: 400, tag: "Denied", allowSqlMessage: true },
  { code: "DNIED", status: 400, tag: "Denied", allowSqlMessage: true },
  { code: "NTFND", status: 404, tag: "NotFound", allowSqlMessage: true },
  { code: "BLCNT", status: 409, tag: "Conflict", allowSqlMessage: true },
  { code: "EMTKN", status: 409, tag: "Conflict", allowSqlMessage: true },
  { code: "ISMBR", status: 409, tag: "Conflict", allowSqlMessage: true },
  { code: "23505", status: 409, tag: "Conflict", allowSqlMessage: false },
  { code: "42501", status: 403, tag: "Forbidden", allowSqlMessage: false },
  { code: "ZZ001", status: 500, tag: "InternalError", allowSqlMessage: false },
] as const;

const ProbeApi = HttpApi.make("probe")
  .add(
    HttpApiGroup.make("probe")
      .add(
        HttpApiEndpoint.get("refuse", "/refuse/:kind", {
          params: S.Struct({ kind: S.String }),
          success: S.Struct({}),
          error: [
            BadGateway,
            Conflict,
            Denied,
            Forbidden,
            InternalError,
            InvalidOperation,
            Locked,
            NotFound,
            PayloadTooLarge,
            RateLimitError,
            ServiceUnavailable,
            TooManyRequests,
            Unauthorized,
          ],
        }),
      )
      .add(
        HttpApiEndpoint.get("database", "/database/:code", {
          params: S.Struct({ code: S.String }),
          success: S.Struct({}),
        }),
      )
      .add(HttpApiEndpoint.get("defect", "/defect", { success: S.Struct({}) }))
      .add(HttpApiEndpoint.get("interrupt", "/interrupt", { success: S.Struct({}) })),
  )
  .middleware(FailureBoundary);

const apiLayer = HttpApiBuilder.layer(ProbeApi).pipe(
  Layer.provide(
    HttpApiBuilder.group(ProbeApi, "probe", (handlers) =>
      handlers
        .handle("refuse", ({ params }) => Effect.fail(refusals[params.kind]!()))
        .handle("database", ({ params }) =>
          Effect.fail(
            databaseError(
              params.code,
              "the SQL's message",
              params.code === "23505" ? "users_username_key" : undefined,
            ),
          ),
        )
        .handle("defect", () => Effect.die("database password"))
        .handle("interrupt", () => Effect.interrupt),
    ),
  ),
  Layer.provide(FailureBoundaryLayer.make(FailureBoundary, toHttpError)),
  Layer.provide(
    Layer.mergeAll(NodeHttpPlatform.layer, NodeFileSystem.layer, NodePath.layer, Etag.layer),
  ),
);

/** The probe API's web handler, disposed when the test scope closes. */
const probe = Effect.acquireRelease(
  Effect.sync(() => HttpRouter.toWebHandler(apiLayer, { disableLogger: true })),
  (web) => Effect.promise(() => web.dispose()),
);

/** Sends one request to the probe API and reads its status and body. */
const answer = (path: string) =>
  Effect.gen(function* () {
    const web = yield* probe;
    const response = yield* Effect.promise(() =>
      web.handler(new Request(`http://localhost${path}`)),
    );
    const body = yield* Effect.promise(() => response.text());
    return { status: response.status, body };
  }).pipe(Effect.scoped);

describe("FailureBoundary wire answers", () => {
  for (const row of refusalRows) {
    it.effect(`answers ${row.kind} with ${row.status} and its ${row.tag} body`, () =>
      Effect.gen(function* () {
        const { status, body } = yield* answer(`/refuse/${row.kind}`);
        expect(status).toBe(row.status);
        expect(JSON.parse(body)).toMatchObject({ _tag: row.tag });
      }),
    );
  }

  for (const row of databaseRows) {
    it.effect(`answers the database code ${row.code} with ${row.status} and ${row.tag}`, () =>
      Effect.gen(function* () {
        const { status, body } = yield* answer(`/database/${row.code}`);
        expect(status).toBe(row.status);
        expect(JSON.parse(body)).toMatchObject({ _tag: row.tag });
        // Only a listed custom code passes the SQL's own message; Postgres text never reaches the client.
        if (row.allowSqlMessage) expect(JSON.parse(body).message).toBe("the SQL's message");
        else expect(body).not.toContain("the SQL's message");
      }),
    );
  }

  it.effect("answers an unexpected defect as a sanitized InternalError", () =>
    Effect.gen(function* () {
      const { status, body } = yield* answer("/defect");
      expect(status).toBe(500);
      expect(body).not.toContain("database password");
      expect(JSON.parse(body)).toMatchObject({
        _tag: "InternalError",
        message: "Something went wrong on our side.",
      });
      expect(JSON.parse(body).traceId).toEqual(expect.any(String));
    }),
  );
});

describe("FailureBoundary middleware", () => {
  it.effect("does not answer an interrupted request as a defect", () =>
    Effect.gen(function* () {
      const web = yield* probe;
      const response = yield* Effect.promise(() =>
        web.handler(new Request("http://localhost/interrupt")),
      );
      // The boundary answers defects with InternalError (500, with a trace id). An interruption
      // is not a defect, so the router's own answer for it stands: 503, with no trace id.
      expect(response.status).toBe(503);
      expect(yield* Effect.promise(() => response.text())).not.toContain("traceId");
    }).pipe(Effect.scoped),
  );
});
