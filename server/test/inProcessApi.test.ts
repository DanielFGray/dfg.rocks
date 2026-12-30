import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { expect, it, vi } from "@effect/vitest";
import { Effect, Exit, FileSystem, Layer } from "effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { Contract } from "../../shared/httpApi.js";
import { InProcessApi } from "../inProcessApi.js";
import { applicationLayer } from "../runtime.js";
import { Worker } from "../../worker/worker.js";
import { sqlSession, unique } from "./sqlSession.js";

// Each path parameter gets a well-formed UUID so the request reaches the route's handler; an id
// that matches no row then answers the route's own 404 rather than failing on a malformed uuid.
const pathParameter = "00000000-0000-0000-0000-000000000000";

/** Every endpoint the server promises, with each path parameter given a value. */
const contractRoutes = Object.values(Contract.groups).flatMap((group) =>
  Object.values(group.endpoints).map((endpoint) => ({
    method: endpoint.method,
    path: endpoint.path.replace(/:[A-Za-z]+/g, pathParameter),
  })),
);

it.layer(
  InProcessApi.layer.pipe(
    Layer.provideMerge(Layer.succeed(Worker, { isRunning: Effect.succeed(true) })),
    Layer.provideMerge(applicationLayer),
  ),
)("in-process API", (it) => {
  // `HttpRouter.toHttpEffect` builds a router of its own, so a route the API layer fails to
  // register answers RouteNotFound and every server function that calls it fails. Pin the whole
  // contract, not the handful of routes the other tests happen to call.
  it.effect("answers every route in the contract", () =>
    Effect.gen(function* () {
      const { handler } = yield* InProcessApi;
      const unanswered: string[] = [];
      for (const { method, path } of contractRoutes) {
        const request = new Request(`http://api.internal${path}`, { method });
        const exit = yield* handler.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(request),
          ),
          Effect.scoped,
          Effect.exit,
        );
        if (!Exit.isSuccess(exit)) unanswered.push(`${method} ${path}`);
      }
      // An empty contract would pass the assertion below without testing anything.
      expect(contractRoutes.length).toBeGreaterThan(0);
      expect(unanswered).toEqual([]);
    }),
  );

  // getAuthUser and confirm-delete-account read the signed-in state through this client, and
  // the browser reads it from GET /api/me. They must not disagree.
  it.effect("answers `me` to a server function as GET /api/me answers the same visitor", () =>
    Effect.gen(function* () {
      const inProcess = yield* InProcessApi;
      const db = yield* Effect.acquireRelease(Effect.sync(sqlSession), (session) =>
        Effect.promise(() => session.end()),
      );
      const owner = (text: string, values: unknown[]) =>
        Effect.promise(() => db.owner.query(text, values));
      const parent = yield* Effect.promise(() => db.createUser("parent"));
      const child = yield* Effect.promise(() => db.createUser("student"));
      // A child with no name: a null column both answers must fill alike.
      yield* owner(`update app_public.users set name = null where id = $1`, [child]);
      const family = yield* owner(
        `insert into app_public.families (slug, name) values ($1::citext, $1) returning id`,
        [unique("parity").replace(/_/g, "-")],
      );
      yield* owner(
        `insert into app_public.family_memberships (family_id, user_id, is_owner, is_billing_contact)
         values ($1, $2, true, true), ($1, $3, false, false)`,
        [family.rows[0].id, parent, child],
      );
      const username = yield* owner(`select username from app_public.users where id = $1`, [parent]);

      const signIn = yield* inProcess.clientFor(new Request("http://site.test/"));
      yield* signIn.api.auth.login({
        payload: { id: username.rows[0].username, password: "password123" },
      });
      const cookie = (yield* signIn.setCookieHeaders)[0]!.split(";")[0]!;
      const visitor = new Request("http://site.test/", { headers: { cookie } });
      const { api } = yield* inProcess.clientFor(visitor);
      yield* api.accounts.switchActiveStudent({ payload: { student_id: child } });

      const answered = yield* api.auth.me();
      const response = yield* inProcess.handler.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(new Request("http://api.internal/api/me", { headers: { cookie } })),
        ),
        Effect.scoped,
      );
      const served = yield* Effect.promise(() => HttpServerResponse.toWeb(response).json());

      expect(answered).toEqual(served);
      expect(answered).toMatchObject({
        activeStudentId: child,
        familyStudents: [{ id: child, name: "" }],
      });
    }),
  );

  // A multipart form is written to a temporary folder that the request's Scope removes. With the
  // application's Scope in its place, each upload would stay on disk until the server stops.
  it.effect("removes the temporary folder of a multipart form when its request ends", () =>
    Effect.gen(function* () {
      const { handler } = yield* InProcessApi;
      const fs = yield* FileSystem.FileSystem;
      const temporary = yield* fs.makeTempDirectoryScoped();
      vi.stubEnv("TMPDIR", temporary);
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      const body = new FormData();
      body.set("error", "access_denied");
      yield* handler.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request("http://api.internal/api/oauth/apple/callback", { method: "POST", body }),
          ),
        ),
        Effect.scoped,
      );
      expect(yield* fs.readDirectory(temporary)).toEqual([]);
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  );
});
