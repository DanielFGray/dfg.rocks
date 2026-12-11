import { describe, expect, it } from "vitest";
import type { Message } from "../../../shared/schemas.js";
import { conversationView, groupByMember } from "./helpers.js";

const staff = new Set(["admin", "teacher"]);
const isStaff = (id: string) => staff.has(id);

let clock = 0;
const msg = (sender_id: string, recipient_id: string): Message => ({
  id: `m${++clock}`,
  sender_id,
  recipient_id,
  body: `${sender_id} to ${recipient_id}`,
  is_read: false,
  created_at: new Date(clock * 1000),
});

describe("groupByMember", () => {
  it("puts every staff member's messages with a member in that member's conversation", () => {
    const question = msg("child", "teacher");
    const adminReply = msg("admin", "child");
    const teacherReply = msg("teacher", "child");
    const other = msg("student", "admin");

    const groups = groupByMember([teacherReply, other, adminReply, question], isStaff);

    expect([...groups.keys()].sort()).toEqual(["child", "student"]);
    expect(groups.get("child")).toEqual([question, adminReply, teacherReply]);
    expect(groups.get("student")).toEqual([other]);
  });

  it("files a message between staff members under its recipient", () => {
    const note = msg("admin", "teacher");
    expect(groupByMember([note], isStaff).get("teacher")).toEqual([note]);
  });
});

describe("conversationView", () => {
  const fromChild = msg("child", "teacher");
  const fromAdmin = msg("admin", "child");

  it("shows staff the member by name, linked, and replies to the member", () => {
    const view = conversationView("child", "Ada", {
      staffSide: true,
      viewPeople: true,
    });
    expect(view).toMatchObject({
      title: "Ada",
      linkedPersonId: "child",
      replyTo: "child",
    });
    expect(view.fromViewerSide(fromAdmin)).toBe(true);
    expect(view.fromViewerSide(fromChild)).toBe(false);
  });

  it("links the member only for a viewer who may open people pages", () => {
    const view = conversationView("child", "Ada", {
      staffSide: true,
      viewPeople: false,
    });
    expect(view.linkedPersonId).toBeNull();
  });

  it("shows the member's side the teacher, unlinked, and lets the server choose the staff recipient", () => {
    const view = conversationView("child", "Ada", {
      staffSide: false,
      viewPeople: false,
    });
    expect(view).toMatchObject({
      title: "Teacher",
      linkedPersonId: null,
      replyTo: undefined,
    });
    expect(view.fromViewerSide(fromChild)).toBe(true);
    expect(view.fromViewerSide(fromAdmin)).toBe(false);
  });
});
