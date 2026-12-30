import crypto from "crypto";
import { Effect, Option, Context, Layer } from "effect";
import * as S from "effect/Schema";
import { sql } from "kysely";
import { AccountRole } from "../../shared/schemas.js";
import { OwnerPool } from "../pools.js";
import { runnerOn } from "@danielfgray/stompbox/db";
import type { DB } from "../../generated/db.js";
import type { SignedIn } from "../../shared/api/guards.js";
import { Forbidden, Unauthorized } from "@danielfgray/stompbox/http";

export const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 30; // 30 days

function generateSecureRandomString(length = 32) {
  return crypto.randomBytes(length).toString("hex");
}

function hashSecret(secret: string) {
  return crypto.createHash("sha256").update(secret).digest();
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseSessionToken(token?: string) {
  if (!token) {
    return null;
  }

  const separatorIndex = token.indexOf(".");
  if (separatorIndex <= 0 || separatorIndex === token.length - 1) {
    return null;
  }

  return {
    cookieId: token.slice(0, separatorIndex),
    secret: token.slice(separatorIndex + 1),
  };
}

function buildToken() {
  const cookieId = generateSecureRandomString();
  const secret = generateSecureRandomString();

  return {
    cookieId,
    secret,
    secretHash: hashSecret(secret),
    expiresAt: new Date(Date.now() + SESSION_TTL_MS),
  };
}

export type SessionResult = SignedIn | null;

export type EffectiveStudentContext = {
  studentId: string;
  isActing: boolean;
};

export function resolveEffectiveStudent(auth: NonNullable<SessionResult>): EffectiveStudentContext {
  const isParent = auth.user.role === "parent";
  const activeStudentId = auth.session.active_student_id;
  if (isParent && activeStudentId) {
    return { studentId: activeStudentId, isActing: true };
  }
  return { studentId: auth.user.id, isActing: false };
}

class SessionUserNotFoundError extends S.TaggedError<
  SessionUserNotFoundError,
  { readonly brand: unique symbol }
>()("SessionUserNotFoundError", { userId: S.String }) {
  get message(): string {
    return `User ${this.userId} not found`;
  }
}

class SessionNotFoundError extends S.TaggedError<
  SessionNotFoundError,
  { readonly brand: unique symbol }
>()("SessionNotFoundError", {
  sessionId: S.String,
}) {
  get message(): string {
    return `Session ${this.sessionId} not found`;
  }
}

export class Sessions extends Context.Service<Sessions>()("dfg-rocks/sessions", {
  make: Effect.gen(function* () {
    // The pool is bound here, so the session methods stay free of OwnerPool in
    // their context: guards and handlers call them where no pool is provided.
    const owner = runnerOn<DB, never>(Effect.succeed(yield* OwnerPool));
    const loadLiveSessionByCookieIdEffect = Effect.fnUntraced(function* (cookieId: string) {
      const row = yield* owner.maybe(
        LiveSessionColumns,
        (k) =>
          k
            .selectFrom("app_private.sessions as s")
            .innerJoin("app_public.users as u", "u.id", "s.user_id")
            .select([
              "s.id as session_id",
              "s.cookie_id",
              "s.user_id",
              "s.expires_at",
              "s.active_student_id",
              "u.username",
              "u.name",
              "u.role",
            ])
            .select(sql<string>`encode(${sql.ref("s.secret_hash")}, 'hex')`.as("secret_hash_hex"))
            .where("s.cookie_id", "=", cookieId),
      );
      return Option.getOrNull(row);
    });
    const validateSessionToken = Effect.fn("Sessions.validateSessionToken")(function* (token?: string) {
      const parsed = parseSessionToken(token);
      if (!parsed) {
        return null;
      }

      const liveSession = yield* loadLiveSessionByCookieIdEffect(parsed.cookieId);
      if (!liveSession) {
        return null;
      }

      if (
        !constantTimeEqual(
          hashSecret(parsed.secret),
          Buffer.from(liveSession.secret_hash_hex, "hex"),
        )
      ) {
        return null;
      }

      if (liveSession.expires_at <= new Date()) {
        yield* owner.exec((k) =>
          k.deleteFrom("app_private.sessions").where("id", "=", liveSession.session_id),
        );
        return null;
      }

      return {
        user: {
          id: liveSession.user_id,
          username: liveSession.username,
          name: liveSession.name ?? "",
          role: liveSession.role,
        },
        session: {
          id: liveSession.session_id,
          cookie_id: liveSession.cookie_id,
          user_id: liveSession.user_id,
          active_student_id: liveSession.active_student_id,
        },
      } satisfies Exclude<SessionResult, null>;
    });
    const requireSession = Effect.fn("Sessions.requireSession")(function* (token: string | undefined) {
      const session = yield* validateSessionToken(token);
      if (!session) {
        return yield* new Unauthorized({ message: "Unauthorized" });
      }
      return session;
    });

    const requireAdminSession = Effect.fn("Sessions.requireAdminSession")(function* (token: string | undefined) {
      const session = yield* requireSession(token);
      if (session.user.role !== "admin") {
        return yield* new Forbidden({ message: "Forbidden", reason: "access_denied" });
      }
      return session;
    });

    /** Admin or teacher, the roles the Staff API guard admits. */
    const requireStaffSession = Effect.fn("Sessions.requireStaffSession")(function* (token: string | undefined) {
      const session = yield* requireSession(token);
      if (session.user.role !== "admin" && session.user.role !== "teacher") {
        return yield* new Forbidden({ message: "Forbidden", reason: "access_denied" });
      }
      return session;
    });

    return {
      createSession: Effect.fn("Sessions.createSession")(function* (userId: string) {
        const row = yield* owner.maybe(
          UserIdColumns,
          (k) =>
            k.selectFrom("app_public.users").select(["id"]).where("id", "=", userId),
        );
        yield* Option.match(row, {
          // The caller names a user it just read; a miss is a defect.
          onNone: () => Effect.die(new SessionUserNotFoundError({ userId })),
          onSome: Effect.succeed,
        });

        const { cookieId, secret, secretHash, expiresAt } = buildToken();

        yield* owner.exec((k) =>
          k.insertInto("app_private.sessions").values({
            user_id: userId,
            cookie_id: cookieId,
            secret_hash: secretHash,
            expires_at: expiresAt,
          }),
        );

        return { token: `${cookieId}.${secret}`, expiresAt };
      }),
      issueTokenForSession: Effect.fn("Sessions.issueTokenForSession")(function* (sessionId: string) {
        const { cookieId, secret, secretHash, expiresAt } = buildToken();

        const row = yield* owner.maybe(
          UserIdColumns,
          (k) =>
            k
              .updateTable("app_private.sessions")
              .set({
                cookie_id: cookieId,
                secret_hash: secretHash,
                expires_at: expiresAt,
              })
              .where("id", "=", sessionId)
              .returning(["id"]),
        );
        yield* Option.match(row, {
          // The session this call just created cannot be gone; a miss is a defect.
          onNone: () => Effect.die(new SessionNotFoundError({ sessionId })),
          onSome: Effect.succeed,
        });

        return { token: `${cookieId}.${secret}`, expiresAt };
      }),
      validateSessionToken,
      requireSession,
      requireAdminSession,
      requireStaffSession,

      updateActiveStudent: Effect.fn("Sessions.updateActiveStudent")(function* (
        sessionId: string,
        studentId: string | null,
      ) {
        yield* owner.exec((k) =>
          k
            .updateTable("app_private.sessions")
            .set({ active_student_id: studentId })
            .where("id", "=", sessionId),
        );
      }),

      deleteSession: Effect.fn("Sessions.deleteSession")(function* (cookieId: string) {
        yield* owner.exec((k) =>
          k.deleteFrom("app_private.sessions").where("cookie_id", "=", cookieId),
        );
      }),

      deleteAllUserSessions: Effect.fn("Sessions.deleteAllUserSessions")(function* (userId: string) {
        yield* owner.exec((k) =>
          k.deleteFrom("app_private.sessions").where("user_id", "=", userId),
        );
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

const LiveSessionColumns = S.Struct({
  session_id: S.String,
  cookie_id: S.String,
  secret_hash_hex: S.String,
  user_id: S.String,
  username: S.String,
  name: S.NullOr(S.String),
  role: AccountRole,
  expires_at: S.Date,
  active_student_id: S.NullOr(S.String),
});

const UserIdColumns = S.Struct({
  id: S.String,
});
