/**
 * The households one unit of the studio holds. Each is a situation the portal and billing have to
 * handle, so every unit, and so every volume, has all of them.
 */
import { Effect, Random } from "effect";
import { bill, payment, type BillLine } from "./bills.js";
import { now, row, uuid } from "./kit.js";
import { conversation, person, studentLife, weeklyLessons, type Context } from "./people.js";
import * as words from "./words.js";

const lessonLines = (
  studentId: string,
  lessons: ReadonlyArray<{ id: string; date: string }>,
  cents: number,
) =>
  lessons.map((lesson) => ({
    studentId,
    type: "lesson" as const,
    description: `Lesson on ${lesson.date}`,
    cents,
    lessonId: lesson.id,
  }));

const family = Effect.fn("Seeds.household.family")(function* (
  context: Context,
  slug: string,
  members: ReadonlyArray<{ id: string; adult: boolean }>,
) {
  const id = yield* uuid;
  return {
    id,
    rows: [
      row("app_public.families", {
        id,
        slug: `${slug}-${context.unit}`,
        name: `The ${yield* Random.choice(words.familyNames)} family`,
      }),
      ...members.map((member, index) =>
        row("app_public.family_memberships", {
          family_id: id,
          user_id: member.id,
          is_owner: member.adult,
          is_billing_contact: index === 0,
        }),
      ),
    ],
  };
});

/** Two parents and two children with studio lessons, paid up, one bill in progress. */
const twoParents = Effect.fn("Seeds.household.twoParents")(function* (context: Context) {
  const parent = yield* person(context, { persona: "parent", role: "parent" });
  const coparent = yield* person(context, { persona: "coparent", role: "parent", google: true });
  const first = yield* person(context, { persona: "kid", role: "student" });
  const second = yield* person(context, { persona: "sibling", role: "student" });
  const home = yield* family(context, "two-parents", [
    { id: parent.id, adult: true },
    { id: coparent.id, adult: true },
    { id: first.id, adult: false },
    { id: second.id, adult: false },
  ]);
  const drums = yield* weeklyLessons(context, {
    studentId: first.id,
    seat: 0,
    location: "studio",
    minutes: 60,
    rateCents: 6000,
    billing: "single_booking",
  });
  const piano = yield* weeklyLessons(context, {
    studentId: second.id,
    seat: 1,
    location: "studio",
    minutes: 30,
    rateCents: 3500,
    billing: "single_booking",
  });
  const paid = yield* bill(context, {
    payerId: parent.id,
    status: "paid",
    lines: lessonLines(first.id, drums.completed.slice(0, 4), 6000),
  });
  const open = yield* bill(context, {
    payerId: parent.id,
    status: "issued",
    lines: lessonLines(second.id, piano.completed.slice(0, 4), 3500),
  });
  const draft = yield* bill(context, {
    payerId: parent.id,
    status: "draft",
    lines: lessonLines(first.id, drums.completed.slice(4), 6000),
  });
  const settled = yield* payment({
    payerId: parent.id,
    billId: paid.id,
    cents: paid.totalCents,
    method: "card",
  });
  const invited = yield* uuid;
  return {
    passwordUserIds: [parent, coparent, first, second].flatMap((p) => p.passwordUserIds),
    rows: [
      ...[parent, coparent, first, second].flatMap((p) => p.rows),
      ...home.rows,
      ...(yield* studentLife(context, first.id, "drums")),
      ...(yield* studentLife(context, second.id, "piano")),
      ...drums.rows,
      ...piano.rows,
      ...paid.rows,
      ...open.rows,
      ...draft.rows,
      ...settled.rows,
      ...(yield* conversation(context, parent.id)),
      row("app_public.testimonials", {
        user_id: parent.id,
        body: words.testimonialBodies[0],
        is_approved: true,
      }),
      row("app_public.family_invitations", {
        family_id: home.id,
        email: `grandparent_${context.unit}@example.com`,
        code: invited.replaceAll("-", "").slice(0, 14),
        invited_role: "parent",
        invited_by: parent.id,
        message: "Come and see the recital!",
        expires_at: context.calendar.at(7, 12),
      }),
    ],
  };
});

/** One parent, one child taught at home and prepaid by the month, with mileage and a discount. */
const homeVisits = Effect.fn("Seeds.household.homeVisits")(function* (context: Context) {
  const { calendar, studio } = context;
  const parent = yield* person(context, { persona: "solo", role: "parent" });
  const child = yield* person(context, { persona: "homekid", role: "student" });
  const home = yield* family(context, "home-visits", [
    { id: parent.id, adult: true },
    { id: child.id, adult: false },
  ]);
  const lessons = yield* weeklyLessons(context, {
    studentId: child.id,
    seat: 2,
    location: "in_person_teacher_travels",
    minutes: 60,
    rateCents: 7000,
    billing: "monthly_prepaid",
  });
  const month = yield* bill(context, {
    payerId: parent.id,
    status: "paid",
    lines: lessonLines(child.id, lessons.completed.slice(0, 4), 7000),
    discountCents: 2800,
  });
  // Paid in full plus 20.00 over, which becomes credit.
  const settled = yield* payment({
    payerId: parent.id,
    billId: month.id,
    cents: month.totalCents + 2000,
    allocateCents: month.totalCents,
    method: "check",
  });
  return {
    passwordUserIds: [...parent.passwordUserIds, ...child.passwordUserIds],
    rows: [
      ...parent.rows,
      ...child.rows,
      ...home.rows,
      ...(yield* studentLife(context, child.id, "guitar")),
      row("app_public.home_addresses", {
        student_id: child.id,
        address: `${yield* Random.nextIntBetween(1, 9999)} ${yield* Random.choice(words.streets)}`,
        round_trip_miles: 27.4,
        miles_status: "ready",
      }),
      ...lessons.rows,
      ...month.rows,
      ...settled.rows,
      // Checkouts the parent left, past their holds, one for each place a lesson can be.
      ...(
        ["studio", "online", "in_person_teacher_travels", "in_person_student_travels"] as const
      ).map((location, index) =>
        row("app_public.booking_holds", {
          student_id: child.id,
          booked_by: parent.id,
          scheduled_at: calendar.at(9 + index, 20),
          duration_minutes: 60,
          location_type: location,
          deposit_cents: 2000,
          expires_at: calendar.at(-1, 12),
        }),
      ),
      row("app_public.credits", {
        payer_id: parent.id,
        student_id: child.id,
        amount_cents: 2000,
        reason: "Overpayment",
        created_by: studio.adminId,
        source_payment_id: settled.id,
      }),
      row("app_public.discounts", {
        payer_id: parent.id,
        label: "Sibling discount",
        discount_type: "percentage",
        discount_value: 10,
        applies_to: "tuition",
        effective_from: calendar.date(-90),
        created_by: studio.adminId,
      }),
      row("app_public.monthly_billing_runs", {
        student_id: child.id,
        billing_month: calendar.month(-1),
        bill_id: month.id,
        due_date: calendar.date(14),
      }),
      row("app_public.monthly_billing_runs", {
        student_id: child.id,
        billing_month: calendar.month(-2),
        due_date: calendar.date(-30),
        status: "failed",
        error: "No rate for the month",
      }),
      ...[
        { offset: -1, status: "generated" },
        { offset: 0, status: "pending" },
        { offset: -2, status: "failed" },
        { offset: 1, status: "processing" },
      ].map(({ offset, status }) =>
        row("app_public.monthly_payments", {
          student_id: child.id,
          billing_month: calendar.month(offset),
          amount_cents: 28000,
          generation_status: status,
          generation_error: status === "failed" ? "The teacher's calendar was full" : null,
          generated_at: status === "generated" ? now : null,
        }),
      ),
      ...(yield* conversation(context, parent.id)),
    ],
  };
});

/** An adult who pays for online lessons, is behind on a bill, and wrote a very long message. */
const adult = Effect.fn("Seeds.household.adult")(function* (context: Context) {
  const { calendar, studio } = context;
  const student = yield* person(context, { persona: "adult", role: "student" });
  const lessons = yield* weeklyLessons(context, {
    studentId: student.id,
    seat: 3,
    location: "online",
    minutes: 30,
    rateCents: 3000,
    billing: "single_booking",
  });
  const overdue = yield* bill(context, {
    payerId: student.id,
    status: "issued",
    dueIn: -21,
    lines: [
      ...lessonLines(student.id, lessons.completed.slice(0, 3), 3000),
      { studentId: student.id, type: "fee", description: "Method book", cents: 2400 },
    ],
    taxCents: 198,
  });
  const partly = yield* payment({
    payerId: student.id,
    billId: overdue.id,
    cents: 5000,
    method: "bank_transfer",
  });
  const inKind = yield* payment({
    payerId: student.id,
    billId: overdue.id,
    cents: 1000,
    method: "other",
  });
  return {
    passwordUserIds: student.passwordUserIds,
    rows: [
      ...student.rows,
      ...(yield* studentLife(context, student.id, "guitar")),
      ...lessons.rows,
      ...overdue.rows,
      ...partly.rows,
      ...inKind.rows,
      // A one-off lesson at the student's place of choice, outside the weekly schedule.
      row("app_public.student_rates", {
        student_id: student.id,
        rate_cents: 6500,
        lesson_duration_minutes: 60,
        location_type: "in_person_student_travels",
      }),
      row("app_public.lessons", {
        student_id: student.id,
        scheduled_at: calendar.at(30, 19),
        duration_minutes: 60,
        location_type: "in_person_student_travels",
        status: "scheduled",
      }),
      row("app_public.bill_adjustments", {
        bill_id: overdue.id,
        amount_cents: -500,
        reason: "Lesson cut short",
        created_by: studio.adminId,
      }),
      row("app_public.tax_exemptions", {
        payer_id: student.id,
        tax_rate_id: studio.taxRateId,
        exemption_reason: "Certificate on file",
        effective_from: calendar.date(-10),
        created_by: studio.adminId,
      }),
      row("app_public.subscriptions", {
        payer_id: student.id,
        stripe_customer_id: `cus_seed_${student.id}`,
        stripe_subscription_id: `sub_seed_${student.id}`,
        status: "active",
        price_id: "price_seed_monthly",
        plan: "monthly",
        current_period_end: calendar.at(20, 12),
        stripe_event_created: calendar.at(-10, 12),
      }),
      ...(yield* conversation(context, student.id)),
      row("app_public.messages", {
        sender_id: student.id,
        recipient_id: studio.teacherId,
        body: "I have a lot of thoughts about swing. ".repeat(263),
      }),
      row("app_public.testimonials", {
        user_id: student.id,
        body: words.testimonialBodies[1],
      }),
      row("app_public.notice_opt_outs", {
        user_id: student.id,
        kind: "lesson_change",
        channel: "email",
      }),
    ],
  };
});

/**
 * An adult whose history went wrong in every way money can: missed lessons, deposits in each
 * state, a refund, credit spent, and bills voided and cancelled.
 */
const lapsed = Effect.fn("Seeds.household.lapsed")(function* (context: Context) {
  const { calendar, studio } = context;
  const student = yield* person(context, { persona: "lapsed", role: "student" });
  const lessons = yield* weeklyLessons(
    context,
    {
      studentId: student.id,
      seat: 4,
      location: "studio",
      minutes: 60,
      rateCents: 6000,
      billing: "single_booking",
    },
    ["cancelled", "no_show"],
  );
  const line = (description: string, type: BillLine["type"] = "single_booking"): BillLine => ({
    studentId: student.id,
    type,
    description,
    cents: 6000,
  });
  const refunded = yield* bill(context, {
    payerId: student.id,
    status: "paid",
    lines: [line("Trial lesson")],
  });
  const paid = yield* payment({
    payerId: student.id,
    billId: refunded.id,
    cents: 6000,
    method: "cash",
  });
  const credited = yield* bill(context, {
    payerId: student.id,
    status: "issued",
    lines: [line("Missed lesson", "adjustment"), line("Goodwill", "credit")],
  });
  const voided = yield* bill(context, {
    payerId: student.id,
    status: "void",
    lines: [line("Duplicate")],
  });
  const cancelled = yield* bill(context, {
    payerId: student.id,
    status: "cancelled",
    lines: [line("Summer workshop", "fee")],
  });
  const creditId = yield* uuid;
  const deposits = yield* Effect.forEach(
    [
      { status: "held", refund: null },
      { status: "captured", refund: null },
      { status: "refunded", refund: "card" },
    ] as const,
    (deposit, index) =>
      Effect.map(uuid, (id) => ({
        id,
        row: row("app_public.lesson_deposits", {
          id,
          lesson_id: lessons.completed[index].id,
          amount_cents: 2000,
          status: deposit.status,
          refund_method: deposit.refund,
          stripe_payment_intent_id: `pi_seed_${id}`,
          stripe_refund_id: deposit.refund === null ? null : `re_seed_${id}`,
        }),
      })),
  );
  return {
    passwordUserIds: student.passwordUserIds,
    rows: [
      ...student.rows,
      ...(yield* studentLife(context, student.id, "drums")),
      ...lessons.rows,
      ...deposits.map((deposit) => deposit.row),
      ...refunded.rows,
      ...paid.rows,
      ...credited.rows,
      ...voided.rows,
      ...cancelled.rows,
      row("app_public.refunds", {
        payment_id: paid.id,
        amount_cents: 2500,
        reason: "Lesson ended early",
        created_by: studio.adminId,
      }),
      row("app_public.credits", {
        id: creditId,
        payer_id: student.id,
        student_id: student.id,
        amount_cents: 5000,
        reason: "Teacher cancelled",
        created_by: studio.adminId,
        expires_at: calendar.at(180, 12),
      }),
      row("app_public.credit_applications", {
        credit_id: creditId,
        bill_id: credited.id,
        amount_cents: 3000,
      }),
      row("app_public.credit_deposit_spends", {
        credit_id: creditId,
        deposit_id: deposits[0].id,
        amount_cents: 2000,
      }),
      row("app_public.subscriptions", {
        payer_id: student.id,
        stripe_customer_id: `cus_seed_${student.id}`,
        stripe_subscription_id: `sub_seed_${student.id}`,
        status: "canceled",
        price_id: "price_seed_monthly",
        plan: "monthly",
        current_period_end: calendar.at(-40, 12),
        cancel_at_period_end: true,
        stripe_event_created: calendar.at(-40, 12),
      }),
    ],
  };
});

/** Accounts with no lessons: brand new, invited, free, and paying only for courses. */
const newcomers = Effect.fn("Seeds.household.newcomers")(function* (context: Context) {
  const { calendar, unit } = context;
  const fresh = yield* person(context, {
    persona: "new",
    role: null,
    onboarded: false,
    verified: false,
  });
  const invited = yield* person(context, {
    persona: "invited",
    role: "student",
    onboarded: false,
    verified: false,
  });
  const member = yield* person(context, { persona: "member", role: null });
  const subscriber = yield* person(context, { persona: "subscriber", role: null, google: true });
  return {
    passwordUserIds: [fresh, invited, member].flatMap((p) => p.passwordUserIds),
    rows: [
      ...[fresh, invited, member, subscriber].flatMap((p) => p.rows),
      row("app_public.family_invitations", {
        user_id: invited.id,
        email: invited.email,
        expires_at: calendar.at(-2, 12),
      }),
      row("app_public.lifetime_passes", {
        user_id: member.id,
        stripe_checkout_session_id: `cs_seed_${member.id}`,
        stripe_payment_intent_id: `pi_seed_${member.id}`,
        amount_cents: 10000,
      }),
      row("app_public.subscriptions", {
        payer_id: subscriber.id,
        stripe_customer_id: `cus_seed_${subscriber.id}`,
        stripe_subscription_id: `sub_seed_${subscriber.id}`,
        status: "past_due",
        price_id: "price_seed_monthly",
        plan: "monthly",
        current_period_end: calendar.at(-3, 12),
        stripe_event_created: calendar.at(-3, 12),
      }),
      row("app_public.testimonials", {
        user_id: member.id,
        body: words.testimonialBodies[2].repeat(20).slice(0, 2000),
      }),
      ...[null, "Link spam"].map((spam, index) =>
        row("app_public.contact_submissions", {
          name: `${words.givenNames[(unit + index) % words.givenNames.length]} Visitor`,
          email: `visitor_${unit}_${index}@example.com`,
          phone: index === 0 ? "555-0100" : null,
          contact_methods: index === 0 ? ["email", "text"] : [],
          instrument: index === 0 ? "drums" : "other",
          format: index === 0 ? "in-person" : "not-sure",
          message: index === 0 ? "Do you teach adults?\n\nEvenings are best." : "",
          spam_reason: spam,
          is_read: index === 1,
        }),
      ),
      row("app_public.beta_applications", {
        name: "Another Teacher",
        email: `studio_${unit}@example.com`,
        instruments: "violin, cello",
        student_count: 0,
        teacher_count: 1,
      }),
    ],
  };
});

export const households = Effect.fn("Seeds.households")(function* (context: Context) {
  return [
    yield* twoParents(context),
    yield* homeVisits(context),
    yield* adult(context),
    yield* lapsed(context),
    yield* newcomers(context),
  ];
});
