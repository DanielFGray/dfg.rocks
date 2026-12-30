import { Effect, Context, Layer, Option, Schema } from "effect";
import { User, AccountRole } from "../../shared/schemas.js";
import { OwnerPool } from "../pools.js";
import { runnerOn } from "@danielfgray/stompbox/db";
import type { DB } from "../../generated/db.js";
import { Sessions } from "./sessions.js";

export type UserRow = Readonly<Pick<User, "id" | "username" | "name" | "role" | "is_verified">>;
export type UserResponse = Pick<
  User,
  "id" | "username" | "name" | "email" | "role" | "is_verified"
>;

/** This file's owner queries; row-level security does not limit the owner. */
const PrimaryEmail = Schema.Struct({ email: Schema.NullOr(Schema.String) });

export class Users extends Context.Service<Users>()("dfg-rocks/users", {
  make: Effect.gen(function* () {
    const sessions = yield* Sessions;
    // The pool is bound here: the login handler calls these methods where no
    // pool is provided.
    const owner = runnerOn<DB, never>(Effect.succeed(yield* OwnerPool));

    const primaryEmailForUser = Effect.fn("Users.primaryEmailForUser")(function* (
      userId: string,
    ) {
      return yield* owner.maybe(PrimaryEmail, (k) =>
        k
          .selectFrom("app_public.user_emails")
          .select("email")
          .where("user_id", "=", userId)
          .orderBy("is_primary", "desc")
          .orderBy("is_verified", "desc")
          .orderBy("id", "desc"),
      );
    });

    return {
      primaryEmailForUser,

      profileById: Effect.fn("Users.profileById")(function* (userId: string) {
        return yield* owner.one(
          ProfileRow,
          (k) =>
            k
              .selectFrom("app_public.users")
              .select(["id", "username", "name", "role", "is_verified"])
              .select((eb) =>
                eb
                  .selectFrom("app_public.user_emails")
                  .select("email")
                  .whereRef("app_public.user_emails.user_id", "=", "app_public.users.id")
                  .orderBy("is_primary", "desc")
                  .orderBy("is_verified", "desc")
                  .orderBy("id", "desc")
                  .limit(1)
                  .as("email"),
              )
              .where("id", "=", userId)
              .limit(1),
        );
      }),

      sessionFromUser: Effect.fn("Users.sessionFromUser")(function* (user: UserRow) {
        const { token, expiresAt } = yield* sessions.createSession(user.id);
        const email = Option.getOrElse(
          Option.map(yield* primaryEmailForUser(user.id), (row) => row.email ?? ""),
          () => "",
        );

        return {
          response: {
            id: user.id,
            username: user.username,
            name: user.name ?? "",
            email,
            role: user.role,
            is_verified: user.is_verified,
          } satisfies UserResponse,
          token,
          expiresAt,
        };
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(Sessions.layer));
}

const ProfileRow = Schema.Struct({
  id: Schema.String,
  username: Schema.String,
  name: Schema.NullOr(Schema.String),
  role: AccountRole,
  is_verified: Schema.Boolean,
  email: Schema.NullOr(Schema.String),
});
