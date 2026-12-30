import { Effect } from "effect";
import { useEffect, useState } from "react";
import { createFileRoute, Link, useLocation, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { useAuth } from "../lib/hooks/useAuth.js";
import { availableSlotsQuery, fetchAuthUser } from "../lib/queries.js";
import {
  defaultLessonLength,
  parseLessonLength,
  LocationType,
  type LessonLength,
  type TimeSlot,
} from "../../shared/schemas.js";
import { bookingDepositCents } from "../../shared/pricing.js";
import { isCalendarDate } from "../../shared/dateRanges.js";
import * as S from "effect/Schema";
import type { BookingOption } from "../../shared/api/lessons.js";
import { formatCents } from "../components/billing/helpers.js";
import { locationOptions } from "../components/lessons/helpers.js";
import { Button } from "../components/ui/Button.js";
import { Select } from "../components/ui/Select.js";
import { EmptyState } from "../components/ui/EmptyState.js";
import { ConfirmDialog } from "../components/ui/ConfirmDialog.js";
import { Main } from "../components/ui/Container.js";
import { Calendar } from "../components/ui/Calendar.js";
import { HeldSlots } from "../components/lessons/HeldSlots.js";
import { HomeAddressCard } from "../components/students/HomeAddressCard.js";
import { AddStudentForm } from "../components/AddStudentForm.js";
import { PortalShell } from "../components/PortalShell.js";
import { Card } from "../components/ui/Card.js";
import { Popover, DialogTrigger, Radio, RadioGroup } from "react-aria-components";
import { CalendarDate } from "@internationalized/date";

export function getDefaultBookingDate() {
  return new Date().toISOString().slice(0, 10);
}

function calendarDateToMonday(calDate: CalendarDate): string {
  const jsDate = new Date(calDate.year, calDate.month - 1, calDate.day);
  const day = jsDate.getDay();
  const diff = jsDate.getDate() - day + (day === 0 ? -6 : 1);
  jsDate.setDate(diff);
  return jsDate.toISOString().slice(0, 10);
}

type BookingSearch = {
  date: string;
  minutes?: LessonLength;
  place?: LocationType;
  /** The start of the chosen time, so a visitor who signs in to book comes back to it. */
  slot?: string;
};

// Open to a visitor with no account, so it stands outside the /_authed layout.
export const Route = createFileRoute("/book-lesson")({
  ssr: "data-only",
  validateSearch: (search: Record<string, unknown>): BookingSearch => ({
    date:
      typeof search.date === "string" && isCalendarDate(search.date)
        ? search.date
        : getDefaultBookingDate(),
    minutes: parseLessonLength(search.minutes),
    ...(S.is(LocationType)(search.place) ? { place: search.place } : {}),
    ...(typeof search.slot === "string" ? { slot: search.slot } : {}),
  }),
  loaderDeps: ({ search }) => ({
    date: search.date,
    minutes: search.minutes ?? defaultLessonLength,
  }),
  loader: async ({ deps, context }) => {
    const auth = await fetchAuthUser(context.queryClient);
    await context.queryClient.ensureQueryData(
      availableSlotsQuery(deps.date, deps.minutes, auth.activeStudentId ?? undefined),
    );
  },
  head: () => ({ meta: [{ title: "Book a Lesson | DFG" }] }),
  component: BookLessonPage,
  pendingComponent: () => <Main className="text-muted">Loading...</Main>,
});

/* ---------------------------------------------------------------------------
 * Constants
 * --------------------------------------------------------------------------- */

const homeVisit: LocationType = "in_person_teacher_travels";

function locationLabel(location: LocationType): string {
  return locationOptions.find((option) => option.value === location)?.label ?? location;
}

/** What the payer pays for a length at a place: the lesson's price, or a plan's extra minutes. */
function lengthLabel(option: BookingOption, minutes: number, price: number): string {
  if (option.billing_model === "single_booking") return `${minutes} minutes, ${formatCents(price)}`;
  return price === 0
    ? `${minutes} minutes, in your plan`
    : `${minutes} minutes, ${formatCents(price)} extra`;
}

/* ---------------------------------------------------------------------------
 * Helpers
 * --------------------------------------------------------------------------- */

function formatTime(value: Date): string {
  return value.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  });
}

function formatWeekLabel(dateStr: string): string {
  return new Date(dateStr).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
  });
}

function formatDayLabel(value: Date): string {
  return value.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

function formatConfirmDate(value: Date): string {
  return value.toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
  });
}

/* ---------------------------------------------------------------------------
 * BookLessonPage
 * --------------------------------------------------------------------------- */

function BookLessonPage() {
  const { user } = useAuth();
  if (user) {
    return (
      <PortalShell>
        <Booking />
      </PortalShell>
    );
  }
  return (
    <>
      <header className="mx-auto flex max-w-[1100px] justify-between px-5 pt-6 text-sm md:px-8">
        <Link to="/" className="text-muted hover:text-primary">
          Home
        </Link>
        <Link to="/login" search={{ redirect: "/book-lesson" }} className="text-accent">
          Log in
        </Link>
      </header>
      <Booking />
    </>
  );
}

function Booking() {
  const navigate = useNavigate();
  const setSearch = Route.useNavigate();
  const queryClient = useQueryClient();
  const search = Route.useSearch();
  const href = useLocation({ select: (location) => location.href });
  const minutes = search.minutes ?? defaultLessonLength;
  const { user, isParent, familyStudents, activeStudentId } = useAuth();
  const { data: availability } = useSuspenseQuery(
    availableSlotsQuery(search.date, minutes, activeStudentId ?? undefined),
  );
  const isFreeMember = user !== null && user.role === null;

  // A free member says who the lesson is for; a parent picks a child; anyone else is the student.
  const [freeChoice, setFreeChoice] = useState<"me" | "child" | null>(null);
  const [pickedChildId, setPickedChildId] = useState<string | null>(null);
  const [addingChild, setAddingChild] = useState(false);
  // A new active student (the nav's switcher, or a child just added) replaces an earlier pick.
  const [trackedActiveStudentId, setTrackedActiveStudentId] = useState(activeStudentId);
  if (trackedActiveStudentId !== activeStudentId) {
    setTrackedActiveStudentId(activeStudentId);
    setPickedChildId(null);
  }
  const childId = pickedChildId ?? activeStudentId ?? familyStudents[0]?.id ?? null;
  const studentId = isParent
    ? childId
    : isFreeMember && freeChoice !== "me"
      ? null
      : (user?.id ?? null);
  // Whose prices the page shows: a free member sees their own before choosing; with no student
  // (signed out, or a parent with no child yet) it shows the studio's.
  const pricedFor = studentId ?? (isFreeMember ? user.id : null);

  // Shares its cache with the address card, which polls while the miles are looked up; a change
  // of the miles asks for the options again, so the home visit's mileage appears once known.
  const { data: homeAddress } = useQuery({
    queryKey: ["home-address", studentId],
    queryFn: () =>
      Effect.runPromise(
        api.homeAddresses.homeAddress({
          params: { studentId: studentId ?? "" },
        }),
      ),
    enabled: studentId !== null,
  });
  const { data: options } = useQuery({
    queryKey: ["booking-options", pricedFor, homeAddress?.miles ?? null],
    queryFn: () =>
      Effect.runPromise(
        pricedFor === null
          ? api.public.bookingPrices()
          : api.lessons.bookingOptions({ query: { student_id: pricedFor } }),
      ),
    // Keeps the places on screen while new miles reprice them, but not another student's places.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === pricedFor ? previous : undefined,
  });
  // The chosen place while the student has a rate there, else the first place they have one.
  const option =
    options?.find((candidate) => candidate.location_type === search.place) ?? options?.[0];
  const needsAddress =
    studentId !== null && option?.location_type === homeVisit && option.mileage_cents === null;

  const chosenSlot =
    availability._tag === "Slots"
      ? availability.slots.find((slot) => slot.start.toISOString() === search.slot)
      : undefined;

  /** Changes what the page shows; a chosen time belongs to the old view, so it is dropped. */
  const change = (patch: Partial<BookingSearch>) =>
    // Built from the latest URL: a click can land before the last change has rendered.
    void setSearch({
      search: (previous) => ({ ...previous, slot: undefined, ...patch }),
      replace: true,
      resetScroll: false,
    });
  const choose = (slot: TimeSlot) =>
    change({ slot: slot.start.toISOString(), place: option?.location_type });
  const shiftWeek = (days: number) => {
    const date = new Date(search.date);
    date.setDate(date.getDate() + days);
    change({ date: date.toISOString().slice(0, 10) });
  };

  // A place in the address that the student has no rate for — a sign-in return with another
  // student's prices, or a rate staff withdrew — must not silently book as the first place on
  // the list: drop it, and with it a chosen time from that view.
  const placeMissing =
    search.place !== undefined &&
    options !== undefined &&
    !options.some((candidate) => candidate.location_type === search.place);
  useEffect(() => {
    if (placeMissing) change({ place: undefined });
  }, [placeMissing, change]);

  const bookMutation = useMutation({
    mutationFn: (slot: TimeSlot) =>
      Effect.runPromise(
        api.lessons.bookLesson({
          payload: {
            scheduled_at: slot.start,
            duration_minutes: minutes,
            location_type: option?.location_type ?? "online",
            student_id: studentId ?? undefined,
          },
        }),
      ),
    onSuccess: async (booking) => {
      if (booking._tag === "PayDeposit") {
        // Stripe's hosted page collects the deposit; the lesson appears once Stripe confirms it.
        window.location.assign(booking.checkout_url);
        return;
      }
      void queryClient.invalidateQueries({ queryKey: ["available-slots"] });
      void queryClient.invalidateQueries({ queryKey: ["my-lessons"] });
      void queryClient.invalidateQueries({ queryKey: ["dashboard"] });
      // Credit that pays the deposit books at once, which admits a free member. My Lessons lets them
      // in by the cached account, so that is read again first.
      await queryClient.invalidateQueries({ queryKey: ["auth", "user"] });
      void navigate({ to: "/my-lessons" });
    },
  });

  // Group slots by day for display
  const slotsByDay = new Map<string, Array<TimeSlot>>();
  if (availability._tag === "Slots") {
    availability.slots.forEach((slot) => {
      const dayKey = formatDayLabel(slot.start);
      const existing = slotsByDay.get(dayKey);
      if (existing) {
        existing.push(slot);
      } else {
        slotsByDay.set(dayKey, [slot]);
      }
    });
  }

  const chosenTime = chosenSlot
    ? `${formatConfirmDate(chosenSlot.start)} at ${formatTime(chosenSlot.start)}`
    : "";
  const childName = familyStudents.find((child) => child.id === studentId);
  /** What the chosen length costs here, so the dialog shows the price it books, not only the deposit. */
  const priceNote = (() => {
    const chosenLength = option?.lengths.find((length) => length.minutes === minutes);
    if (!chosenLength) return "";
    const price = formatCents(chosenLength.price_cents);
    return option?.billing_model === "single_booking"
      ? ` The lesson is ${price}; the deposit is ${formatCents(bookingDepositCents)}.`
      : chosenLength.price_cents === 0
        ? " The lesson is in your plan."
        : ` The lesson is ${price} beyond your plan.`;
  })();
  const chosenPlace = option ? locationLabel(option.location_type) : "";

  return (
    <Main data-testid="book-lesson">
      <h1 className="mb-6 text-3xl font-bold tracking-tight">Book a Lesson</h1>

      {user ? <HeldSlots /> : null}

      {availability._tag === "CalendarNotConnected" ? (
        <EmptyState message="Online booking is unavailable right now. Please contact your teacher to book a lesson." />
      ) : options === undefined ? null : (
        <>
          {isFreeMember || isParent ? (
            <div className="mb-6 flex flex-col gap-3" data-testid="booking-who">
              {isFreeMember ? (
                <RadioGroup
                  value={freeChoice}
                  onChange={(value) => setFreeChoice(value === "me" ? "me" : "child")}
                  className="flex flex-wrap items-center gap-4"
                >
                  <span className="text-sm font-medium">Who is this lesson for?</span>
                  <Radio value="me" className={radioClass} data-testid="booking-for-me">
                    Me
                  </Radio>
                  <Radio value="child" className={radioClass} data-testid="booking-for-child">
                    My child
                  </Radio>
                </RadioGroup>
              ) : familyStudents.length > 0 ? (
                <div className="flex flex-wrap items-end gap-3">
                  <Select
                    id="booking-student"
                    name="student_id"
                    label="Who is this lesson for?"
                    options={familyStudents.map((s) => ({
                      value: s.id,
                      label: s.name || s.username,
                    }))}
                    value={childId ?? ""}
                    onChange={setPickedChildId}
                    data-testid="booking-student"
                  />
                  <Button
                    variant="ghost"
                    onClick={() => setAddingChild((open) => !open)}
                    data-testid="booking-add-child"
                  >
                    Add another child
                  </Button>
                </div>
              ) : null}
              {freeChoice === "child" ||
              (isParent && (addingChild || familyStudents.length === 0)) ? (
                <Card className="max-w-md">
                  <AddChild onAdded={() => setAddingChild(false)} />
                </Card>
              ) : null}
            </div>
          ) : null}

          {option === undefined ? (
            <EmptyState message="No lesson prices are set up for you yet. Please contact your teacher to book a lesson." />
          ) : (
            <>
              {/* The places the student has a rate for, and the lesson lengths with their prices */}
              <div className="mb-6 flex flex-wrap gap-4">
                <Select
                  id="booking-location"
                  name="location_type"
                  label="Lesson Type"
                  options={options.map((candidate) => ({
                    value: candidate.location_type,
                    label: locationLabel(candidate.location_type),
                  }))}
                  value={option.location_type}
                  onChange={(v) => change({ place: v as LocationType })}
                  data-testid="booking-location"
                />
                <Select
                  id="booking-length"
                  name="duration_minutes"
                  label="Length"
                  options={option.lengths.map((length) => ({
                    value: String(length.minutes),
                    label: lengthLabel(option, length.minutes, length.price_cents),
                  }))}
                  value={String(minutes)}
                  onChange={(v) => change({ minutes: parseLessonLength(v) })}
                  data-testid="booking-length"
                />
              </div>

              {option.location_type !== homeVisit ? null : needsAddress ? (
                <div className="mb-6 flex flex-col gap-3" data-testid="booking-needs-address">
                  <p className="text-sm text-muted">
                    A lesson at your home adds mileage past the free distance. Save the address and
                    we check the driving distance; the open times appear once it is known.
                  </p>
                  {homeAddress?.miles_status === "failed" ? (
                    <p className="text-sm text-muted">
                      If the address is right and still cannot be found, contact your teacher, who
                      can enter the distance by hand.
                    </p>
                  ) : null}
                  <HomeAddressCard studentId={studentId} isStaff={false} />
                </div>
              ) : (
                <p className="mb-6 text-sm text-muted" data-testid="booking-mileage">
                  {option.mileage_cents === null
                    ? "A lesson at your home adds mileage past the free distance, worked out from your address before you book."
                    : option.mileage_cents === 0
                      ? "No mileage: your home is inside the free distance."
                      : `Mileage for a lesson at your home: ${formatCents(option.mileage_cents)}, added to the bill.`}
                </p>
              )}

              {search.slot && availability._tag === "Slots" && !chosenSlot ? (
                <p role="status" className="mb-6 text-sm" data-testid="booking-slot-taken">
                  The time you chose is no longer open. Choose another.
                </p>
              ) : chosenSlot && user && studentId === null ? (
                <p role="status" className="mb-6 text-sm" data-testid="booking-choose-who">
                  You chose {chosenTime}. Say who the lesson is for to book it.
                </p>
              ) : null}

              {/* Week navigation */}
              <div className="mb-6 flex items-center justify-between gap-4">
                <Button variant="ghost" onClick={() => shiftWeek(-7)} data-testid="prev-week">
                  Previous Week
                </Button>
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium text-muted md:text-base">
                    Week of {formatWeekLabel(search.date)}
                  </span>
                  <DialogTrigger>
                    <Button variant="ghost" size="icon" aria-label="Pick a date">
                      <svg
                        className="h-4 w-4"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
                        <line x1="16" y1="2" x2="16" y2="6" />
                        <line x1="8" y1="2" x2="8" y2="6" />
                        <line x1="3" y1="10" x2="21" y2="10" />
                      </svg>
                    </Button>
                    <Popover className="rounded-xl border border-overlay/10 bg-card p-4 shadow-2xl">
                      <Calendar
                        value={null}
                        onChange={(date) => {
                          const monday = calendarDateToMonday(date);
                          change({ date: monday });
                        }}
                      />
                    </Popover>
                  </DialogTrigger>
                </div>
                <Button variant="ghost" onClick={() => shiftWeek(7)} data-testid="next-week">
                  Next Week
                </Button>
              </div>

              {/* Slots by day */}
              {needsAddress ? null : slotsByDay.size === 0 ? (
                <EmptyState message="No available slots this week. Try another week." />
              ) : (
                <div className="flex flex-col gap-6">
                  {Array.from(slotsByDay.entries()).map(([dayLabel, daySlots]) => (
                    <div key={dayLabel}>
                      <h3 className="mb-2 text-sm font-semibold tracking-wider text-muted uppercase">
                        {dayLabel}
                      </h3>
                      <div className="flex flex-wrap gap-2">
                        {daySlots.map((slot) => (
                          <button
                            key={slot.start.toISOString()}
                            type="button"
                            onClick={() => choose(slot)}
                            className="cursor-pointer rounded-lg border border-overlay/10 bg-overlay/5 px-4 py-2 text-sm font-medium text-primary transition-colors hover:border-accent/50 hover:bg-accent/20"
                            data-testid="slot"
                          >
                            {formatTime(slot.start)}
                          </button>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Booking confirmation dialog */}
              <ConfirmDialog
                open={chosenSlot !== undefined && studentId !== null && !needsAddress}
                title="Confirm Booking"
                message={`Book a ${minutes}-minute ${chosenPlace} lesson on ${chosenTime}${
                  childName ? ` for ${childName.name || childName.username}` : ""
                }?${priceNote}`}
                confirmLabel="Book Lesson"
                variant="default"
                onConfirm={async () => {
                  if (chosenSlot) await bookMutation.mutateAsync(chosenSlot);
                }}
                onCancel={() => change({})}
              />

              <ConfirmDialog
                open={chosenSlot !== undefined && user === null}
                title="Sign in to book"
                message={`Sign in to book the ${minutes}-minute ${chosenPlace} lesson on ${chosenTime}. We bring you back to this time.${priceNote}`}
                confirmLabel="Continue with Google"
                onConfirm={() => {
                  window.location.assign(`/api/oauth/google?redirect=${encodeURIComponent(href)}`);
                }}
                onCancel={() => change({})}
              >
                <p className="mb-6 text-sm">
                  <Link to="/login" search={{ redirect: href }} className="text-accent">
                    Log in with a password or email link instead
                  </Link>
                </p>
              </ConfirmDialog>
            </>
          )}
        </>
      )}
    </Main>
  );
}

const radioClass =
  "cursor-pointer rounded-lg border border-overlay/10 bg-overlay/5 px-4 py-2 text-sm font-medium data-[selected]:border-accent data-[selected]:bg-accent/20 data-[focus-visible]:outline-2";

function AddChild({ onAdded }: { onAdded: () => void }) {
  const [name, setName] = useState("");
  return <AddStudentForm name={name} onNameChange={setName} onAdded={onAdded} />;
}
