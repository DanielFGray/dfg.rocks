import { describe, expect, it } from "vitest";
import { serializeLesson, serializeUser } from "../../shared/responseMappers.js";

describe("response mappers", () => {
  it("keeps a lesson's instants as Dates and its empty fields null", () => {
    const scheduled_at = new Date("2026-03-08T17:00:00.000Z");
    const lesson = serializeLesson({
      id: "l1",
      student_id: "s1",
      gcal_event_id: null,
      scheduled_at,
      duration_minutes: 30,
      location_type: "online",
      status: "scheduled",
      cancellation_reason: null,
      cancelled_at: null,
      completed_at: null,
      cancellation_fee_cents: 0,
      remainder_due_cents: 0,
      created_at: scheduled_at,
    });

    expect(lesson.scheduled_at).toEqual(scheduled_at);
    expect(lesson.cancelled_at).toBeNull();
    expect(lesson.recurring_schedule_id).toBeNull();
  });

  it("shows a missing name or address as an empty string and keeps a free member's null role", () => {
    const row = {
      id: "u1",
      username: "kid",
      name: null,
      email: null,
      role: null,
      is_verified: false,
      onboarded_at: null,
    };

    expect(serializeUser(row)).toEqual({
      id: "u1",
      username: "kid",
      name: "",
      email: "",
      role: null,
      is_verified: false,
    });
  });
});
