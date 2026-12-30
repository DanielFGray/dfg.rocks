import { fromAbsolute, parseDate, startOfWeek, toCalendarDate } from "@internationalized/date";

export const BUSINESS_TIME_ZONE = "America/Chicago";

/** A `YYYY-MM-DD` string that names a real day: 2030-02-30 and 2030-99-99 fail. */
export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  try {
    parseDate(value);
    return true;
  } catch {
    return false;
  }
}

export interface DateRange {
  /** Inclusive lower UTC instant. */
  from: Date;
  /** Exclusive upper UTC instant. */
  to: Date;
}

function localDateAt(instant: Date) {
  return toCalendarDate(fromAbsolute(instant.getTime(), BUSINESS_TIME_ZONE));
}

function rangeForLocalDates(from: ReturnType<typeof localDateAt>, days: number): DateRange {
  return {
    from: from.toDate(BUSINESS_TIME_ZONE),
    to: from.add({ days }).toDate(BUSINESS_TIME_ZONE),
  };
}

/**
 * Whether a `YYYY-MM-DD` due date is before the Galveston local day containing `instant`.
 * The due day itself is still on time.
 */
export function isPastDue(dueDate: string, instant: Date = new Date()): boolean {
  return dueDate < localDateAt(instant).toString();
}

/** Returns the Galveston local day containing `instant` as a half-open UTC instant range. */
export function todayRange(instant: Date = new Date()): DateRange {
  return rangeForLocalDates(localDateAt(instant), 1);
}

/** Returns the Galveston Monday-through-Sunday week containing `instant`. */
export function weekRange(instant: Date = new Date()): DateRange {
  const monday = startOfWeek(localDateAt(instant), "en-US", "mon");
  return rangeForLocalDates(monday, 7);
}
