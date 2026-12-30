import type { Kysely } from "kysely";
import type { PublicDB } from "../visitor.js";

/**
 * Bills a completed lesson and returns the bill's id (null when nothing is owed), capturing the
 * lesson's held deposit. Idempotent: a second call returns the first bill.
 */
export const billCompletedLesson = (db: Kysely<PublicDB>, lessonId: string) =>
  db.selectNoFrom((eb) =>
    eb.fn<string | null>("app_public.bill_completed_lesson", [eb.val(lessonId)]).as("bill_id"),
  );

/**
 * Cancels a lesson's open bill, so nothing more is owed for it. Staff call it before they delete
 * the lesson, while the bill's line still names it.
 */
export const cancelLessonBill = (db: Kysely<PublicDB>, lessonId: string) =>
  db.selectNoFrom((eb) =>
    eb
      .fn<unknown>("app_public.settle_single_booking_cancellation", [eb.val(lessonId)])
      .as("settled"),
  );
