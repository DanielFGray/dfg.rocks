import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { Effect, Option, Schema as S } from "effect";
import { withAuthContext } from "../visitor.js";
import { Contract } from "../../shared/httpApi.js";
import { CurrentSession } from "../../shared/api/guards.js";
import { serializeLesson, serializeLessonNote } from "../../shared/responseMappers.js";
import { Lessons } from "../services/lessons.js";
import { Stripe } from "../services/stripe.js";
import { GoogleCalendar } from "../services/googleCalendar.js";
import { resolveEffectiveStudent } from "../services/sessions.js";
import { LessonPolicy } from "../services/lessonPolicy.js";
import { NotFound } from "@danielfgray/stompbox/http";
import { Denied } from "../../shared/api/errors.js";

export const LessonsApiGroupLive = HttpApiBuilder.group(Contract, "lessons", (handlers) =>
  handlers
    .handle(
      "myLessons",
      Effect.fnUntraced(function* ({ query }) {
        const auth = yield* CurrentSession;
        const effective = resolveEffectiveStudent(auth);
        const filterStudentId = effective.isActing ? effective.studentId : undefined;
        const rows = yield* Lessons.use((lessonService) =>
          lessonService
            .myLessons(
              {
                limit: query.limit ?? 50,
                offset: query.offset ?? 0,
                status: query.status,
                from: query.from,
                to: query.to,
              },
              filterStudentId,
            )
            .pipe(withAuthContext(auth.session.id)),
        );
        return rows.map((row) => serializeLesson(row));
      }),
    )
    .handle(
      "myLessonCancellationPolicy",
      Effect.fnUntraced(function* ({ params }) {
        const auth = yield* CurrentSession;
        const effective = resolveEffectiveStudent(auth);
        return yield* Lessons.use((lessonService) =>
          lessonService
            .myLessonCancellationPolicy({
              studentId: effective.studentId,
              lessonId: params.id,
            })
            .pipe(withAuthContext(auth.session.id)),
        );
      }),
    )
    .handle(
      "cancelMyLesson",
      Effect.fnUntraced(function* ({ params, payload }) {
        const auth = yield* CurrentSession;
        const effective = resolveEffectiveStudent(auth);
        const lesson = yield* Lessons.use((lessonService) =>
          lessonService
            .cancelMyLesson({
              studentId: effective.studentId,
              lessonId: params.id,
              reason: payload.reason ?? null,
            })
            .pipe(withAuthContext(auth.session.id)),
        );
        return serializeLesson(lesson);
      }),
    )
    .handle(
      "rescheduleMyLesson",
      Effect.fnUntraced(function* ({ params, payload }) {
        const auth = yield* CurrentSession;
        const effective = resolveEffectiveStudent(auth);
        const lesson = yield* Lessons.use((lessonService) =>
          lessonService
            .rescheduleMyLesson({
              studentId: effective.studentId,
              lessonId: params.id,
              scheduledAt: payload.scheduled_at,
            })
            .pipe(withAuthContext(auth.session.id)),
        );
        return serializeLesson(lesson);
      }),
    )
    .handle(
      "myLessonNotesList",
      Effect.fnUntraced(function* ({ query }) {
        const auth = yield* CurrentSession;
        const effective = resolveEffectiveStudent(auth);
        const filterStudentId = effective.isActing ? effective.studentId : undefined;
        const rows = yield* Lessons.use((lessonService) =>
          lessonService
            .myLessonNotesList(
              {
                limit: query.limit ?? 50,
                offset: query.offset ?? 0,
              },
              filterStudentId,
            )
            .pipe(withAuthContext(auth.session.id)),
        );
        return rows.map((row) => ({
          ...row,
          material_ids: Option.getOrNull(
            S.decodeUnknownOption(S.NullOr(S.Array(S.String)))(row.material_ids),
          ),
        }));
      }),
    )
    .handle(
      "availableSlots",
      Effect.fnUntraced(function* ({ query }) {
        if (!query.date) {
          return yield* new Denied({ message: "Missing date" });
        }
        return yield* GoogleCalendar.use((googleCalendarService) =>
          googleCalendarService.getAvailableSlots({
            date: query.date,
            days: query.days ?? 7,
            duration: query.duration ?? 60,
          }),
        );
      }),
    )
    .handle(
      "bookLesson",
      Effect.fnUntraced(function* ({ payload }) {
        const auth = yield* CurrentSession;
        const effective = resolveEffectiveStudent(auth);
        const studentId = payload.student_id ?? effective.studentId;
        const lessons = yield* Lessons;
        const booking = yield* lessons
          .bookLesson({
            userId: studentId,
            scheduledAt: payload.scheduled_at,
            durationMinutes: payload.duration_minutes,
            locationType: payload.location_type,
          })
          .pipe(withAuthContext(auth.session.id));
        if (booking._tag === "Booked") {
          return { _tag: "Booked", lesson: serializeLesson(booking.lesson) } as const;
        }
        // The hold has committed; Stripe is called outside the visitor transaction. A failed call
        // releases the hold, so the slot does not stay blocked for half an hour.
        const session = yield* Stripe.use((stripe) =>
          stripe.createDepositCheckout({
            holdId: booking.hold.id,
            payerId: auth.user.id,
            amountCents: booking.hold.deposit_cents,
            expiresAt: booking.hold.expires_at,
          }),
        ).pipe(
          Effect.tapError(() =>
            lessons.releaseHold(booking.hold.id).pipe(withAuthContext(auth.session.id)),
          ),
        );
        // Kept on the hold, so a payer who leaves Checkout can return to it or release the slot.
        yield* lessons
          .attachCheckout({ holdId: booking.hold.id, sessionId: session.id, url: session.url })
          .pipe(withAuthContext(auth.session.id));
        return { _tag: "PayDeposit", checkout_url: session.url } as const;
      }),
    )
    .handle(
      "bookingOptions",
      Effect.fnUntraced(function* ({ query }) {
        const auth = yield* CurrentSession;
        const studentId = query.student_id ?? resolveEffectiveStudent(auth).studentId;
        return yield* Lessons.use((lessons) =>
          lessons.bookingOptions(studentId).pipe(withAuthContext(auth.session.id)),
        );
      }),
    )
    .handle(
      "myBookingHolds",
      Effect.fnUntraced(function* () {
        const auth = yield* CurrentSession;
        return yield* Lessons.use((lessons) =>
          lessons.myHolds().pipe(withAuthContext(auth.session.id)),
        );
      }),
    )
    .handle(
      "releaseBookingHold",
      Effect.fnUntraced(function* ({ params }) {
        const auth = yield* CurrentSession;
        const lessons = yield* Lessons;
        const session = yield* lessons
          .myHoldSession(params.id)
          .pipe(withAuthContext(auth.session.id));
        // The session is expired first, so it can no longer be paid once the slot is free. Stripe
        // refuses a session already paid; the hold then stays, and the webhook confirms it.
        if (Option.isSome(session)) {
          yield* Stripe.use((stripe) => stripe.expireCheckout(session.value));
        }
        yield* lessons.releaseHold(params.id).pipe(withAuthContext(auth.session.id));
      }),
    ),
);

export const LessonsAdminApiGroupLive = HttpApiBuilder.group(Contract, "lessonsAdmin", (handlers) =>
  handlers
    .handle(
      "createLesson",
      Effect.fnUntraced(function* ({ payload }) {
        const auth = yield* CurrentSession;
        const lesson = yield* Lessons.use((lessonService) =>
          lessonService
            .createLesson({
              studentId: payload.student_id,
              scheduledAt: payload.scheduled_at,
              durationMinutes: payload.duration_minutes,
              locationType: payload.location_type,
              gcalEventId: null,
            })
            .pipe(withAuthContext(auth.session.id)),
        );
        return serializeLesson(lesson);
      }),
    )
    .handle(
      "updateLesson",
      Effect.fnUntraced(function* ({ params, payload }) {
        const auth = yield* CurrentSession;
        const lesson = yield* Lessons.use((lessonService) =>
          lessonService
            .updateLesson(params.id, {
              scheduledAt: payload.scheduled_at,
              durationMinutes: payload.duration_minutes,
              locationType: payload.location_type,
            })
            .pipe(withAuthContext(auth.session.id)),
        );
        if (!lesson) {
          return yield* new NotFound({ message: "Lesson not found" });
        }
        return serializeLesson(lesson);
      }),
    )
    .handle(
      "deleteLesson",
      Effect.fnUntraced(function* (context) {
        const auth = yield* CurrentSession;
        const { params } = context;
        const lesson = yield* Lessons.use((lessonService) =>
          lessonService.deleteLesson(params.id).pipe(withAuthContext(auth.session.id)),
        );
        if (!lesson) {
          return yield* new NotFound({ message: "Lesson not found" });
        }
        return { success: true as const };
      }),
    )
    .handle(
      "cancelLesson",
      Effect.fnUntraced(function* ({ params, payload }) {
        const auth = yield* CurrentSession;
        const lessons = yield* Lessons;
        const cancelled = yield* lessons
          .cancelLesson(params.id, {
            reason: payload.reason ?? null,
            deposit: payload.deposit ?? null,
          })
          .pipe(withAuthContext(auth.session.id));
        if (cancelled.refund !== null) {
          // The cancel has committed with the deposit marked refunded; Stripe is called outside the
          // visitor transaction. If Stripe fails, the lesson stays cancelled and cancelling it
          // again retries the refund (Stripe's idempotency key makes a retry safe).
          const refund = cancelled.refund;
          const refundId = yield* Stripe.use((stripe) => stripe.refundDeposit(refund));
          yield* lessons
            .recordCardRefund(refund.depositId, refundId)
            .pipe(withAuthContext(auth.session.id));
        }
        return serializeLesson(cancelled.lesson);
      }),
    )
    .handle(
      "lessonDeposit",
      Effect.fnUntraced(function* ({ params }) {
        const auth = yield* CurrentSession;
        const deposit = yield* Lessons.use((lessonService) =>
          lessonService.lessonDeposit(params.id).pipe(withAuthContext(auth.session.id)),
        );
        return { deposit: Option.getOrNull(deposit) };
      }),
    )
    .handle(
      "completeLesson",
      Effect.fnUntraced(function* ({ params }) {
        const auth = yield* CurrentSession;
        const lesson = yield* Lessons.use((lessonService) =>
          lessonService.completeLesson(params.id).pipe(withAuthContext(auth.session.id)),
        );
        return serializeLesson(lesson);
      }),
    )
    .handle(
      "lessons",
      Effect.fnUntraced(function* ({ query }) {
        const auth = yield* CurrentSession;
        const lessons = yield* Lessons.use((lessonService) =>
          lessonService
            .listLessons({
              limit: query.limit ?? 50,
              offset: query.offset ?? 0,
              studentId: query.student_id,
              status: query.status,
              from: query.from ? new Date(query.from) : undefined,
              to: query.to ? new Date(query.to) : undefined,
            })
            .pipe(withAuthContext(auth.session.id)),
        );
        return lessons.map(serializeLesson);
      }),
    )
    .handle(
      "saveLessonNote",
      Effect.fnUntraced(function* ({ params, payload }) {
        const auth = yield* CurrentSession;
        const note = yield* Lessons.use((lessonService) =>
          lessonService
            .saveLessonNote(params.id, {
              topicsCovered: payload.topics_covered ?? null,
              homework: payload.homework ?? null,
              progressObservations: payload.progress_observations ?? null,
              notes: payload.notes ?? null,
              materialIds: payload.material_ids ? [...payload.material_ids] : null,
              draft: payload.draft ?? true,
            })
            .pipe(withAuthContext(auth.session.id)),
        );
        return serializeLessonNote(note);
      }),
    )
    .handle(
      "lessonNote",
      Effect.fnUntraced(function* (context) {
        const auth = yield* CurrentSession;
        const { params } = context;
        const note = yield* Lessons.use((lessonService) =>
          lessonService.getLessonNote(params.id).pipe(withAuthContext(auth.session.id)),
        );
        if (!note) {
          return yield* new NotFound({ message: "Lesson note not found" });
        }
        return serializeLessonNote(note);
      }),
    )
    .handle(
      "publishLessonNote",
      Effect.fnUntraced(function* (context) {
        const auth = yield* CurrentSession;
        const { params } = context;
        const note = yield* Lessons.use((lessonService) =>
          lessonService.publishLessonNote(params.id).pipe(withAuthContext(auth.session.id)),
        );
        if (!note) {
          return yield* new NotFound({ message: "Lesson note not found" });
        }
        return serializeLessonNote(note);
      }),
    )
    .handle(
      "workingHours",
      Effect.fnUntraced(function* () {
        return yield* GoogleCalendar.use((googleCalendarService) =>
          googleCalendarService.getWorkingHours(),
        );
      }),
    )
    .handle(
      "cancellationPolicySettings",
      Effect.fnUntraced(function* () {
        return yield* LessonPolicy.use((lessonPolicyService) => lessonPolicyService.getSettings());
      }),
    )
    .handle(
      "saveCancellationPolicySettings",
      Effect.fnUntraced(function* ({ payload }) {
        return yield* LessonPolicy.use((lessonPolicyService) =>
          lessonPolicyService.saveSettings(payload),
        );
      }),
    )
    .handle(
      "saveWorkingHours",
      Effect.fnUntraced(function* ({ payload }) {
        yield* GoogleCalendar.use((googleCalendarService) =>
          googleCalendarService.setWorkingHours(payload),
        );
        return { success: true as const };
      }),
    ),
);
