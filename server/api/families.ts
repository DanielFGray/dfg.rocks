import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { Effect, Config } from "effect";
import { withAuthContext } from "../visitor.js";
import { Contract } from "../../shared/httpApi.js";
import { CurrentSession } from "../../shared/api/guards.js";
import { Families } from "../services/families.js";
import { Sessions } from "../services/sessions.js";
import { Forbidden } from "@danielfgray/stompbox/http";
import { Denied } from "../../shared/api/errors.js";
import { checkRateLimit } from "../rateLimit.js";

export const FamiliesApiGroupLive = HttpApiBuilder.group(Contract, "families", (handlers) =>
  handlers
    .handle(
      "createChild",
      Effect.fnUntraced(function* ({ payload }) {
        const auth = yield* CurrentSession;
        // A free member who adds a child becomes a parent (app_public.add_my_child).
        if (auth.user.role !== "parent" && auth.user.role !== null) {
          return yield* new Forbidden({
            message: "Only parents can create child accounts",
            reason: "access_denied",
          });
        }
        const child = yield* Families.use((familyService) =>
          familyService
            .createChild(payload.name, payload.instruments)
            .pipe(withAuthContext(auth.session.id)),
        );
        // The owner connection can reference the child only after the visitor transaction commits.
        yield* Sessions.use((sessionService) =>
          sessionService.updateActiveStudent(auth.session.id, child.id),
        );
        return child;
      }),
    )
    .handle(
      "family",
      Effect.fnUntraced(function* () {
        const auth = yield* CurrentSession;
        return yield* Families.use((familyService) =>
          familyService.family(auth.user.id).pipe(withAuthContext(auth.session.id)),
        );
      }),
    )
    .handle(
      "removeFamilyMember",
      Effect.fnUntraced(function* ({ payload }) {
        const auth = yield* CurrentSession;
        yield* Families.use((familyService) =>
          familyService
            .removeFamilyMember(auth.user.id, payload.user_id)
            .pipe(withAuthContext(auth.session.id)),
        );
        return { success: true as const };
      }),
    )
    .handle(
      "inviteFamilyMember",
      Effect.fnUntraced(function* ({ request, payload }) {
        yield* checkRateLimit("family-invite", request.headers);
        const auth = yield* CurrentSession;
        yield* Families.use((familyService) =>
          familyService
            .inviteFamilyMember(auth.user.id, payload)
            .pipe(withAuthContext(auth.session.id)),
        );
        return { success: true as const };
      }),
    )
    .handle(
      "setChildEmail",
      Effect.fnUntraced(function* ({ params, payload }) {
        const auth = yield* CurrentSession;
        if (auth.user.role !== "parent") {
          return yield* new Forbidden({
            message: "Only parents can manage child accounts",
            reason: "access_denied",
          });
        }
        yield* Families.use((familyService) =>
          familyService.setChildEmail(auth.session.id, auth.user.id, params.childId, payload.email),
        );
        return { success: true as const };
      }),
    )
    .handle(
      "requestChildPasswordSet",
      Effect.fnUntraced(function* ({ params }) {
        const auth = yield* CurrentSession;
        if (auth.user.role !== "parent") {
          return yield* new Forbidden({
            message: "Only parents can manage child accounts",
            reason: "access_denied",
          });
        }
        return yield* Families.use((familyService) =>
          familyService.requestChildPasswordSet(auth.session.id, auth.user.id, params.childId),
        );
      }),
    )
    .handle(
      "setChildPassword",
      Effect.fnUntraced(function* ({ params, payload }) {
        const auth = yield* CurrentSession;
        yield* Families.use((familyService) =>
          familyService.setChildPassword(
            auth.session.id,
            params.childId,
            payload.token,
            payload.password,
          ),
        );
        return { success: true as const };
      }),
    ),
);

export const FamiliesAdminApiGroupLive = HttpApiBuilder.group(
  Contract,
  "familiesAdmin",
  (handlers) =>
    handlers
      .handle(
        "createFamily",
        Effect.fnUntraced(function* ({ payload }) {
          const auth = yield* CurrentSession;
          const familyResult = yield* Families.use((familyService) =>
            familyService
              .createFamily({
                slug: payload.slug,
                name: payload.name,
              })
              .pipe(withAuthContext(auth.session.id)),
          );
          const family = Array.isArray(familyResult) ? familyResult[0] : familyResult;
          if (!family) {
            return yield* Effect.die(new Error("Failed to create family"));
          }
          return family;
        }),
      )
      .handle(
        "families",
        Effect.fnUntraced(function* () {
          const auth = yield* CurrentSession;
          const rows = yield* Families.use((familyService) =>
            familyService.listFamilies().pipe(withAuthContext(auth.session.id)),
          );
          return rows;
        }),
      )
      .handle(
        "qrInvite",
        Effect.fnUntraced(function* ({ params, payload }) {
          const auth = yield* CurrentSession;
          let familyId = params.familyId;
          if (familyId === "new") {
            const name = payload.name;
            const slug = payload.slug;
            if (!name || !slug) {
              return yield* new Denied({
                message: "Name and slug are required when creating a new family",
              });
            }
            const family = yield* Families.use((familyService) =>
              familyService
                .createQrInviteFamily({
                  name,
                  slug,
                })
                .pipe(withAuthContext(auth.session.id)),
            );
            familyId = family.id;
          }
          const invitation = yield* Families.use((familyService) =>
            familyService.createQrInvite(familyId, payload.invited_role),
          );
          const rootUrl = yield* Config.String("VITE_ROOT_URL").pipe(Effect.orDie);
          return {
            invitationId: invitation.id,
            code: invitation.code,
            url: `${rootUrl}/accept-invite?id=${invitation.id}&code=${invitation.code}`,
            expiresAt: invitation.expires_at.toISOString(),
          };
        }),
      )
      .handle(
        "familyInvitations",
        Effect.fnUntraced(function* (context) {
          const auth = yield* CurrentSession;
          const { params } = context;
          return (yield* Families.use((familyService) =>
            familyService
              .listFamilyInvitations(params.familyId)
              .pipe(withAuthContext(auth.session.id)),
          )).map((invitation) => ({
            ...invitation,
            invited_role:
              invitation.invited_role === "parent"
                ? ("parent" as const)
                : invitation.invited_role === "student"
                  ? ("student" as const)
                  : null,
          }));
        }),
      ),
);
