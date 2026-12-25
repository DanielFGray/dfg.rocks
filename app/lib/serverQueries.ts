import { Effect, Option } from "effect";
import * as S from "effect/Schema";
import { createServerFn } from "@tanstack/react-start";
import { getCookie } from "@tanstack/react-start/server";
import { Forbidden } from "@danielfgray/stompbox/http";
import { runServerEffect } from "./serverEffect.js";
import { userCan } from "./capabilities.js";
import { withAuthContext } from "../../server/visitor.js";
import { Sessions, resolveEffectiveStudent } from "../../server/services/sessions.js";
import { Courses } from "../../server/services/courses.js";
import { People } from "../../server/services/people.js";
import { Families } from "../../server/services/families.js";
import { Invitations } from "../../server/services/invitations.js";
import { Materials } from "../../server/services/materials.js";
import { Messages } from "../../server/services/messages.js";
import { Lessons } from "../../server/services/lessons.js";
import { Practice } from "../../server/services/practice.js";
import { Account } from "../../server/services/account.js";
import { Testimonials } from "../../server/services/testimonials.js";
import { TestimonialReminder } from "../../server/services/testimonialReminder.js";
import { GoogleCalendar } from "../../server/services/googleCalendar.js";
import { todayRange, weekRange } from "../../shared/dateRanges.js";
import * as SharedSchemas from "../../shared/schemas.js";
import { LessonLength } from "../../shared/schemas.js";
import type {
  AssignedMaterial,
  Course,
  CourseDetail,
  Family,
  Lesson,
  LessonNote,
  Material,
  ModuleWithMaterials,
  PersonSummary,
  User,
} from "../../shared/schemas.js";
import type { PendingInvitation } from "../../shared/api/invitations.js";
import {
  normalizeStudents,
  serializeCourse,
  serializeCourseDetail,
  serializeFamily,
  serializeLesson,
  serializeLessonNote,
  serializeLibraryMaterial,
  serializeMaterial,
  serializeMessage,
  serializeTestimonial,
  serializeUserEmail,
} from "../../shared/responseMappers.js";

export type CourseDetailLoaded = {
  kind: "loaded";
  signedIn: boolean;
  course: CourseDetail & { modules: readonly ModuleWithMaterials[] };
  enrolledStudents: readonly User[];
  allStudents: readonly User[];
};

// Anyone may read a public course, with or without an account. A course the reader may not read is
// hidden by row security, so it is `locked` for a signed-in reader and `sign-in` for a visitor with
// no account (the route sends that visitor to sign in), or `missing` when it does not exist.
export type CourseDetailPageData =
  | CourseDetailLoaded
  | { kind: "locked"; signedIn: true }
  | { kind: "sign-in" }
  | { kind: "missing" };

const CourseId = S.String.pipe(S.check(S.isUUID()));

export const getCourses = createServerFn({ method: "GET" }).handler(() =>
  runServerEffect(
    Effect.gen(function* () {
      const session = yield* Sessions.use((sessions) =>
        sessions.requireSession(getCookie("session")),
      );
      const effective = resolveEffectiveStudent(session);
      const filterStudentId = effective.isActing ? effective.studentId : undefined;
      const data = yield* Courses.use((courseService) =>
        courseService.courses(filterStudentId).pipe(withAuthContext(session.session.id)),
      );
      return data.map(serializeCourse) satisfies Course[];
    }),
  ),
);

export const getCourseDetailData = createServerFn({ method: "GET" })
  .validator(S.toStandardSchemaV1(S.Struct({ courseId: S.String })))
  .handler(({ data }) =>
    runServerEffect(
      Effect.gen(function* () {
        // No session is a visitor with no account, not an error: a public course is theirs to read.
        const session = yield* Sessions.use((sessions) =>
          sessions.validateSessionToken(getCookie("session")),
        );
        const canAdminister = userCan(session?.user, "administer");
        const signedIn = session !== null;
        // A course id that is not a uuid names no course, so it is missing without a query.
        return yield* Option.match(S.decodeOption(CourseId)(data.courseId), {
          onNone: () => Effect.succeed({ kind: "missing" } satisfies CourseDetailPageData),
          onSome: (courseId) =>
            Effect.gen(function* () {
              const course = yield* Courses.use((courseService) =>
                courseService.courseById(courseId),
              ).pipe(
                Effect.asSome,
                Effect.catchTag("NotFound", () => Effect.succeedNone),
              );
              return yield* Option.match(course, {
                onNone: () =>
                  Effect.gen(function* () {
                    // Admins read every course, so only a reader who is not an admin can be locked out.
                    const exists = yield* Courses.use((courseService) =>
                      courseService.courseExists(courseId),
                    );
                    return (
                      !exists || canAdminister
                        ? { kind: "missing" }
                        : signedIn
                          ? { kind: "locked", signedIn: true }
                          : { kind: "sign-in" }
                    ) satisfies CourseDetailPageData;
                  }),
                onSome: (loadedCourse) =>
                  Effect.gen(function* () {
                    if (!canAdminister) {
                      return {
                        kind: "loaded",
                        signedIn,
                        course: serializeCourseDetail(loadedCourse),
                        enrolledStudents: [],
                        allStudents: [],
                      } satisfies CourseDetailPageData;
                    }
                    const [enrolledStudents, allStudents] = yield* Effect.all([
                      Courses.use((courseService) => courseService.listCourseStudents(courseId)),
                      People.use((people) => people.listPeople("student")),
                    ]);
                    return {
                      kind: "loaded",
                      signedIn,
                      course: serializeCourseDetail(loadedCourse),
                      enrolledStudents: normalizeStudents(enrolledStudents),
                      allStudents: normalizeStudents(allStudents),
                    } satisfies CourseDetailPageData;
                  }),
              });
            }).pipe(withAuthContext(session?.session.id)),
        });
      }),
    ),
  );

export const getLibrary = createServerFn({ method: "GET" }).handler(() =>
  runServerEffect(
    Effect.gen(function* () {
      const token = getCookie("session");
      const session = yield* Sessions.use((sessions) => sessions.requireSession(token));
      if (!userCan(session.user, "administer")) {
        return null;
      }
      const rows = yield* Materials.use((materialService) =>
        materialService
          .library({
            limit: 1000,
            offset: 0,
          })
          .pipe(withAuthContext(session.session.id)),
      );
      return rows.map(serializeLibraryMaterial);
    }),
  ),
);

export const getMessagesPageData = createServerFn({ method: "GET" }).handler(() =>
  runServerEffect(
    Effect.gen(function* () {
      const session = yield* Sessions.use((sessions) =>
        sessions.requireSession(getCookie("session")),
      );
      return yield* Effect.gen(function* () {
        const messageService = yield* Messages;

        const effective = resolveEffectiveStudent(session);
        const filterStudentId = effective.isActing ? effective.studentId : undefined;

        const messages = yield* messageService.messages(
          {
            limit: 50,
            offset: 0,
          },
          filterStudentId,
        );
        const participantIds = new Set(messages.flatMap((m) => [m.sender_id, m.recipient_id]));
        const participants = yield* messageService.participants([...participantIds]);

        return {
          messages: messages.map(serializeMessage),
          participants,
          /** The member whose conversation a viewer outside staff reads and writes in. */
          ownMemberId: effective.studentId,
        };
      }).pipe(withAuthContext(session.session.id));
    }),
  ),
);

export type PeoplePageData = {
  people: readonly PersonSummary[];
  families: Family[];
  pendingInvitations: readonly PendingInvitation[];
};

export const getPeoplePageData = createServerFn({ method: "GET" }).handler(() =>
  runServerEffect(
    Effect.gen(function* () {
      const session = yield* Sessions.use((sessions) =>
        sessions.requireStaffSession(getCookie("session")),
      );
      const [people, families, pendingInvitations] = yield* Effect.all([
        People.use((people) => people.listPeople()),
        Families.use((familyService) => familyService.listFamilies()),
        Invitations.use((invitations) => invitations.pendingInvitations()),
      ]).pipe(withAuthContext(session.session.id));
      return {
        people,
        families: families.map(serializeFamily),
        pendingInvitations,
      } satisfies PeoplePageData;
    }),
  ),
);

export const getAssignmentsPageData = createServerFn({ method: "GET" }).handler(() =>
  runServerEffect(
    Effect.gen(function* () {
      const token = yield* Effect.sync(() => getCookie("session"));
      const session = yield* Sessions.use((sessionService) =>
        sessionService.validateSessionToken(token),
      );
      if (!session) throw new Error("Unauthorized");
      return yield* Effect.gen(function* () {
        const effective = resolveEffectiveStudent(session);
        const filterStudentId = effective.isActing ? effective.studentId : undefined;

        const materialService = yield* Materials;

        if (userCan(session.user, "manageAssignments")) {
          const peopleSvc = yield* People;
          const [studentsResult, libraryResult] = yield* Effect.all([
            peopleSvc.listPeople("student"),
            materialService.library({
              limit: 1000,
              offset: 0,
            }),
          ]);

          return {
            kind: "staff" as const,
            students: normalizeStudents(studentsResult),
            allMaterials: libraryResult.map((m) => ({
              id: m.id,
              title: m.title,
              original_filename: m.original_filename,
              mime_type: m.mime_type,
              file_size: m.file_size,
              visibility: m.visibility,
              notation_tracks: S.decodeUnknownSync(
                S.NullishOr(S.Array(SharedSchemas.MaterialNotationTrack)),
              )(m.notation_tracks),
            })),
          } as {
            kind: "staff";
            students: User[];
            allMaterials: Material[];
          };
        }

        const assignments = yield* materialService.assignments(filterStudentId);

        return {
          kind: "student" as const,
          materials: assignments.map(serializeMaterial),
        } as {
          kind: "student";
          materials: AssignedMaterial[];
        };
      }).pipe(withAuthContext(session.session.id));
    }),
  ),
);

export const getStudentAssignments = createServerFn({ method: "GET" }).handler(() =>
  runServerEffect(
    Effect.gen(function* () {
      const session = yield* Sessions.use((sessions) =>
        sessions.requireSession(getCookie("session")),
      );
      const assignments = yield* Materials.use((materials) =>
        materials.assignments().pipe(withAuthContext(session.session.id)),
      );
      return assignments.map(serializeMaterial);
    }),
  ),
);

export const getSubmissionsPageData = createServerFn({ method: "GET" }).handler(() =>
  runServerEffect(
    Effect.gen(function* () {
      const token = getCookie("session");
      const session = yield* Sessions.use((sessions) => sessions.requireSession(token));
      if (!userCan(session.user, "administer")) {
        throw new Forbidden({ message: "Forbidden", reason: "access_denied" });
      }
      const { inbox, spam, families } = yield* Effect.all({
        inbox: Practice.use((practiceService) => practiceService.listSubmissions(5000, 0)),
        spam: Practice.use((practiceService) => practiceService.listSubmissions(5000, 0, true)),
        families: Families.use((familyService) => familyService.listFamilies()),
      }).pipe(withAuthContext(session.session.id));
      return { inbox, spam, families: families.map(serializeFamily) };
    }),
  ),
);

export type MyLessonsPageData = {
  lessons: Lesson[];
  notes: LessonNote[];
};

export const getMyLessonsPageData = createServerFn({ method: "GET" }).handler(() =>
  runServerEffect(
    Effect.gen(function* () {
      const session = yield* Sessions.use((sessions) =>
        sessions.requireSession(getCookie("session")),
      );
      const lessonService = yield* Lessons;

      const effective = resolveEffectiveStudent(session);
      const filterStudentId = effective.isActing ? effective.studentId : undefined;

      const [lessons, notes] = yield* Effect.all([
        lessonService.myLessons({ limit: 50, offset: 0 }, filterStudentId),
        lessonService.myLessonNotesList({ limit: 100, offset: 0 }, filterStudentId),
      ]).pipe(withAuthContext(session.session.id));

      return {
        lessons: lessons.map(serializeLesson),
        notes: notes.map(serializeLessonNote),
      } satisfies MyLessonsPageData;
    }),
  ),
);

export const getLessonsPageData = createServerFn({ method: "GET" }).handler(() =>
  runServerEffect(
    Effect.gen(function* () {
      const session = yield* Sessions.use((sessions) =>
        sessions.requireAdminSession(getCookie("session")),
      );
      const [lessons, students] = yield* Effect.all([
        Lessons.use((lessonService) =>
          lessonService.listLessons({
            limit: 50,
            offset: 0,
          }),
        ),
        People.use((people) => people.listPeople("student")),
      ]).pipe(withAuthContext(session.session.id));

      return {
        lessons: lessons.map(serializeLesson),
        students: normalizeStudents(students),
      } as {
        lessons: ReturnType<typeof serializeLesson>[];
        students: User[];
      };
    }),
  ),
);

const defaultLessonLength: LessonLength = 60;

function parseLessonLength(value: unknown): LessonLength {
  const minutes = Number(value);
  return LessonLength.literals.find((length) => length === minutes) ?? defaultLessonLength;
}

export const getBookLessonSlots = createServerFn({ method: "GET" })
  .validator((data: unknown) => {
    const obj = data as Record<string, unknown>;
    return {
      date: typeof obj.date === "string" ? obj.date : new Date().toISOString().slice(0, 10),
      minutes: parseLessonLength(obj.minutes),
    };
  })
  .handler(async ({ data }) => {
    const token = getCookie("session");
    await runServerEffect(Sessions.use((sessions) => sessions.requireSession(token)));
    return runServerEffect(
      GoogleCalendar.use((googleCalendarService) =>
        googleCalendarService.getAvailableSlots({
          date: data.date,
          days: 7,
          duration: data.minutes,
        }),
      ),
    );
  });

export const getDashboardPageData = createServerFn({ method: "GET" }).handler(() =>
  runServerEffect(
    Effect.gen(function* () {
      const token = yield* Effect.sync(() => getCookie("session"));
      const session = yield* Sessions.use((sessionService) =>
        sessionService.validateSessionToken(token),
      );
      if (!session) throw new Error("Unauthorized");
      return yield* Effect.gen(function* () {
        const effective = resolveEffectiveStudent(session);
        const filterStudentId = effective.isActing ? effective.studentId : undefined;

        if (userCan(session.user, "administer")) {
          const today = todayRange();
          const week = weekRange();
          const data = yield* Effect.all({
            students: People.use((people) => people.listPeople("student")),
            messages: Messages.use((messageService) =>
              messageService.messages({
                limit: 50,
                offset: 0,
              }),
            ),
            todayLessons: Lessons.use((lessonService) =>
              lessonService.listLessons({
                limit: 50,
                offset: 0,
                from: today.from,
                to: today.to,
              }),
            ),
            weekLessons: Lessons.use((lessonService) =>
              lessonService.listLessons({
                limit: 50,
                offset: 0,
                from: week.from,
                to: week.to,
              }),
            ),
            courses: Courses.use((courseService) => courseService.listCourses()),
            submissions: Practice.use((practiceService) =>
              practiceService.listSubmissions(5000, 0),
            ),
            testimonials: Testimonials.use((testimonialService) =>
              testimonialService.listTestimonials(),
            ),
          });
          const adminMessages: ReturnType<typeof serializeMessage>[] =
            data.messages.map(serializeMessage);
          const adminTodayLessons: ReturnType<typeof serializeLesson>[] =
            data.todayLessons.map(serializeLesson);
          const adminWeekLessons: ReturnType<typeof serializeLesson>[] =
            data.weekLessons.map(serializeLesson);
          return {
            kind: "admin" as const,
            students: normalizeStudents(data.students),
            messages: adminMessages,
            todayLessons: adminTodayLessons,
            weekLessons: adminWeekLessons,
            courses: [...(yield* S.decodeEffect(S.Array(SharedSchemas.Course))(data.courses))],
            unreadSubmissions: data.submissions.filter((submission) => !submission.is_read),
            pendingTestimonials: data.testimonials
              .filter((testimonial) => !testimonial.is_approved)
              .map(serializeTestimonial),
          };
        }

        const [data, canShowTestimonialPrompt] = yield* Effect.all([
          Effect.all({
            messages: Messages.use((messageService) =>
              messageService.messages({ limit: 50, offset: 0 }, filterStudentId),
            ),
            assignments: Materials.use((materialService) =>
              materialService.assignments(filterStudentId),
            ),
            scheduledLessons: Lessons.use((lessonService) =>
              lessonService.myLessons(
                { status: "scheduled", limit: 5, offset: 0 },
                filterStudentId,
              ),
            ),
            courses: Courses.use((courseService) => courseService.courses(filterStudentId)),
            testimonial: Testimonials.use((testimonialService) =>
              testimonialService.testimonial(session.user.id),
            ),
          }),
          TestimonialReminder.use((testimonialReminderService) =>
            testimonialReminderService.getPromptEnabled(session.user.id),
          ),
        ]);
        const studentMessages: ReturnType<typeof serializeMessage>[] =
          data.messages.map(serializeMessage);
        const studentAssignments: ReturnType<typeof serializeMaterial>[] =
          data.assignments.map(serializeMaterial);
        const studentScheduledLessons: ReturnType<typeof serializeLesson>[] =
          data.scheduledLessons.map(serializeLesson);
        return {
          kind: "student" as const,
          messages: studentMessages,
          assignments: studentAssignments,
          scheduledLessons: studentScheduledLessons,
          courses: [...(yield* S.decodeEffect(S.Array(SharedSchemas.Course))(data.courses))],
          testimonial: data.testimonial ? serializeTestimonial(data.testimonial) : null,
          canShowTestimonialPrompt,
        };
      }).pipe(withAuthContext(session.session.id));
    }),
  ),
);

export const getSettingsPageData = createServerFn({ method: "GET" }).handler(() =>
  runServerEffect(
    Effect.gen(function* () {
      const session = yield* Sessions.use((sessions) =>
        sessions.requireSession(getCookie("session")),
      );
      return yield* Effect.gen(function* () {
        const emailsEffect = Account.use((accountService) => accountService.myEmails());

        if (!userCan(session.user, "administer")) {
          const [emails, testimonial] = yield* Effect.all([
            emailsEffect,
            Testimonials.use((testimonialService) =>
              testimonialService.testimonial(session.user.id),
            ),
          ]);

          return {
            emails: emails.map(serializeUserEmail),
            testimonial: testimonial ? serializeTestimonial(testimonial) : null,
            gcalStatus: null,
            workingHours: null,
            testimonialReminderIntervalDays: null,
            adminTestimonials: null,
          };
        }

        const [emails, gcalStatus, workingHours, intervalDays, adminTestimonials] =
          yield* Effect.all([
            emailsEffect,
            GoogleCalendar.use((googleCalendarService) =>
              googleCalendarService.getGoogleCalendarStatus(),
            ),
            GoogleCalendar.use((googleCalendarService) => googleCalendarService.getWorkingHours()),
            TestimonialReminder.use((testimonialReminderService) =>
              testimonialReminderService.getIntervalDays(),
            ),
            Testimonials.use((testimonialService) => testimonialService.listTestimonials()),
          ]);

        return {
          emails: emails.map(serializeUserEmail),
          testimonial: null,
          gcalStatus: {
            connected: gcalStatus.connected,
            calendar_id: typeof gcalStatus.calendar_id === "string" ? gcalStatus.calendar_id : null,
          },
          workingHours,
          testimonialReminderIntervalDays: intervalDays,
          adminTestimonials: adminTestimonials.map(serializeTestimonial),
        };
      }).pipe(withAuthContext(session.session.id));
    }),
  ),
);
