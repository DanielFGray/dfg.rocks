import { Effect, Context, Layer } from "effect";
import * as S from "effect/Schema";
import { sql } from "kysely";
import { visitorDb } from "@danielfgray/stompbox/visitor";
import type { DB } from "../../generated/db.js";
import {
  AssignedMaterial,
  EnrolledCourse,
  FamilyInviteRole,
  type FreeMember,
  type User,
  UserRole,
  AccountRole,
} from "../../shared/schemas.js";
import { NotFound } from "@danielfgray/stompbox/http";

/**
 * This file's queries, typed by the generated tables and run on the visitor
 * transaction that `withAuthContext` provides: every method here runs inside
 * one request's transaction, and row security limits what it reads.
 */
const visitor = visitorDb<DB>();

/**
 * Every account, whatever its role. Callers that need learners pass "student" to listPeople;
 * learner-only work (rates, enrollments) lives in Students.
 */
export class People extends Context.Service<People>()("dfg-rocks/people", {
  make: Effect.succeed({
    /** Every account, or only the accounts in `role`; `personId` narrows to that account. */
    listPeople: Effect.fn("People.listPeople")(function* (role?: UserRole, personId?: string) {
      return yield* visitor.all(ProfileRow, (k) => {
        let query = k
          .selectFrom("app_public.users")
          .select(["id", "username", "name", "role", "is_verified"])
          .select((eb) =>
            eb
              .selectFrom("app_public.user_emails")
              .select("email")
              .whereRef("app_public.user_emails.user_id", "=", "app_public.users.id")
              .where("is_primary", "=", true)
              .limit(1)
              .as("email"),
          );
        if (role) query = query.where("role", "=", role);
        if (personId) query = query.where("id", "=", personId);
        return query;
      });
    }),
    /**
     * One account with its learner fields. The learner lists are empty for a non-student, so the
     * page hides those sections.
     */
    getPerson: Effect.fn("People.getPerson")(function* (personId: string) {
      const row = yield* visitor.maybe(
        PersonDetailRow,
        (k) =>
          k
            .with("s", (qb) =>
              qb
                .selectFrom("app_public.users")
                .select(["id", "username", "name", "role", "is_verified"])
                .select((eb) =>
                  eb
                    .selectFrom("app_public.user_emails")
                    .select("email")
                    .whereRef("app_public.user_emails.user_id", "=", "app_public.users.id")
                    .where("is_primary", "=", true)
                    .limit(1)
                    .as("email"),
                )
                .where("id", "=", personId),
            )
            .with("c", (qb) =>
              qb
                .selectFrom("app_public.enrollments as e")
                .innerJoin("app_public.courses as c", "c.id", "e.course_id")
                .where("e.student_id", "=", personId)
                .select(["c.id", "c.title", "c.instrument"]),
            )
            .with("m", (qb) =>
              qb
                .selectFrom("app_public.student_materials as sm")
                .innerJoin("app_public.materials as m", "m.id", "sm.material_id")
                .leftJoin("app_public.assignment_progress as ap", (join) =>
                  join
                    .onRef("ap.material_id", "=", "sm.material_id")
                    .onRef("ap.student_id", "=", "sm.student_id"),
                )
                .where("sm.student_id", "=", personId)
                .select((eb) => [
                  "m.id",
                  "m.title",
                  "m.original_filename",
                  "m.mime_type",
                  eb.cast("m.file_size", "integer").as("file_size"),
                  "m.visibility",
                  "m.notation_tracks",
                  "sm.assigned_track_index",
                  eb.fn.coalesce("ap.listened_seconds", eb.val(0)).as("listened_seconds"),
                ]),
            )
            .selectFrom("s")
            .selectAll("s")
            .select((eb) => [
              eb.fn
                .coalesce(
                  eb
                    .selectFrom("c")
                    .select(eb.fn.jsonAgg(eb.fn("row_to_json", [sql`c.*`])).as("_")),
                  sql`'[]'::json`,
                )
                .as("enrolled_courses"),
              eb.fn
                .coalesce(
                  eb
                    .selectFrom("m")
                    .select(eb.fn.jsonAgg(eb.fn("row_to_json", [sql`m.*`])).as("_")),
                  sql`'[]'::json`,
                )
                .as("assigned_materials"),
            ]),
      );
      const found = yield* Effect.fromOption(row, () => new NotFound({ message: "Account not found" }));
      const enrolledCourses = yield* S.decodeUnknownEffect(S.Array(EnrolledCourse))(
        found.enrolled_courses,
      ).pipe(Effect.orDie);
      const assignedMaterials = yield* S.decodeUnknownEffect(S.Array(AssignedMaterial))(
        found.assigned_materials,
      ).pipe(Effect.orDie);
      return {
        ...found,
        enrolled_courses: enrolledCourses,
        assigned_materials: assignedMaterials,
      };
    }),
    /** The families a person belongs to, with the person's flags in each. */
    personFamilies: Effect.fn("People.personFamilies")(function* (personId: string) {
      return yield* visitor.all(
        PersonFamilyColumns,
        (k) =>
          k
            .selectFrom("app_public.family_memberships as fm")
            .innerJoin("app_public.families as f", "f.id", "fm.family_id")
            .select(["f.id", "f.name", "fm.is_owner", "fm.is_billing_contact"])
            .where("fm.user_id", "=", personId)
            .orderBy("f.name"),
      );
    }),
    /**
     * Sets an account's role through app_public.set_user_role. That function refuses a non-admin
     * caller and a self-change. It keeps at least one admin through its lock order, so this method
     * does not check the last admin. The family billing rule runs at commit, so its BLCNT refusal
     * comes from the same transaction.
     */
    setUserRole: Effect.fn("People.setUserRole")(function* (userId: string, role: UserRole) {
      return yield* visitor.one(
        SetUserRoleColumns,
        (k) =>
          k
            .selectFrom(
              sql<
                Pick<User, "id" | "role">
              >`app_public.set_user_role(${userId}::uuid, ${role}::app_public.user_role)`.as("u"),
            )
            .selectAll(),
      );
    }),
    /**
     * One row per free member: the account, what admitting it needs, and the contact submissions
     * its verified email matches. The SQL function is security definer because the provider and
     * the session sit behind the visitor role's reach, and it refuses a non-staff caller.
     */
    listFreeMembers: Effect.fn("People.listFreeMembers")(function* () {
      const members = yield* visitor.all(FreeMemberColumns, (k) =>
        k.selectFrom(sql<FreeMemberSqlRow>`app_public.list_free_members()`.as("fm")).selectAll("fm"),
      );
      return yield* Effect.forEach(
        members,
        Effect.fn("People.decodeFreeMember")(function* (member) {
          const submissions = yield* S.decodeUnknownEffect(S.Array(MatchedSubmissionRow))(
            member.submissions,
          ).pipe(Effect.orDie);
          return { ...member, submissions } satisfies FreeMember;
        }),
      );
    }),
    /**
     * Admits a free member as a student or a parent through app_public.admit_free_member. The
     * SQL function refuses a non-admin caller, refuses a teacher role, and keeps a role the
     * account gained meanwhile, so the caller reads the row it returns.
     */
    admitPerson: Effect.fn("People.admitPerson")(function* (userId: string, role: FamilyInviteRole) {
      return yield* visitor.one(
        SetUserRoleColumns,
        (k) =>
          k
            .selectFrom(
              sql<
                Pick<User, "id" | "role">
              >`app_public.admit_free_member(${userId}::uuid, ${role}::app_public.user_role)`.as("u"),
            )
            .selectAll(),
      );
    }),
    /** Puts an existing account into a family at once. The SQL function refuses a non-admin. */
    addFamilyMember: Effect.fn("People.addFamilyMember")(function* (userId: string, familyId: string) {
      return yield* visitor.exec((k) =>
        k
          .selectNoFrom(
            sql`app_public.add_family_member(${userId}::uuid, ${familyId}::uuid)`.as("added"),
          ),
      );
    }),
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

const ProfileRow = S.Struct({
  id: S.String,
  username: S.String,
  name: S.NullOr(S.String),
  role: AccountRole,
  is_verified: S.Boolean,
  email: S.NullOr(S.String),
});

const PersonDetailRow = S.Struct({
  id: S.String,
  username: S.String,
  name: S.NullOr(S.String),
  role: AccountRole,
  is_verified: S.Boolean,
  email: S.NullOr(S.String),
  enrolled_courses: S.Unknown,
  assigned_materials: S.Unknown,
});

const PersonFamilyColumns = S.Struct({
  id: S.String,
  name: S.String,
  is_owner: S.Boolean,
  is_billing_contact: S.Boolean,
});

const SetUserRoleColumns = S.Struct({
  id: S.String,
  role: AccountRole,
});

/** The row app_public.list_free_members returns, before its submissions json is decoded. */
type FreeMemberSqlRow = {
  id: string;
  username: string;
  name: string | null;
  email: string | null;
  created_at: Date;
  provider: "google" | "apple" | "password" | null;
  last_session_at: Date | null;
  submissions: unknown;
};

const FreeMemberColumns = S.Struct({
  id: S.String,
  username: S.String,
  name: S.NullOr(S.String),
  email: S.NullOr(S.String),
  created_at: S.Date,
  provider: S.NullOr(S.Union([S.Literal("google"), S.Literal("apple"), S.Literal("password")])),
  last_session_at: S.NullOr(S.Date),
  submissions: S.Unknown,
});

const MatchedSubmissionRow = S.Struct({
  id: S.String,
  name: S.String,
  email: S.String,
  instrument: S.String,
  format: S.String,
  message: S.String,
  is_read: S.Boolean,
  created_at: S.DateFromString,
});
