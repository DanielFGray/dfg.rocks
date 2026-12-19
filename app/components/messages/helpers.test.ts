import { describe, expect, it } from "vitest";
import type { Message } from "../../../shared/schemas.js";
import { conversationView, groupByMember, unreadCount, unreadMessages } from "./helpers.js";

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
    const view = conversationView("child", [fromChild, fromAdmin], "Ada", {
      staffSide: true,
      viewPeople: true,
    });
    expect(view).toMatchObject({ title: "Ada", linkedPersonId: "child", replyTo: "child" });
    expect(view.fromViewerSide(fromAdmin)).toBe(true);
    expect(view.fromViewerSide(fromChild)).toBe(false);
  });

  it("links the member only for a viewer who may open people pages", () => {
    const view = conversationView("child", [fromChild], "Ada", {
      staffSide: true,
      viewPeople: false,
    });
    expect(view.linkedPersonId).toBeNull();
  });

  it("shows the member's side the teacher, unlinked", () => {
    const view = conversationView("child", [fromChild, fromAdmin], "Ada", {
      staffSide: false,
      viewPeople: false,
    });
    expect(view).toMatchObject({ title: "Teacher", linkedPersonId: null });
    expect(view.fromViewerSide(fromChild)).toBe(true);
    expect(view.fromViewerSide(fromAdmin)).toBe(false);
  });

  it.each([
    ["staff wrote last", [msg("child", "teacher"), msg("admin", "child")], "admin"],
    ["the member wrote last", [msg("admin", "child"), msg("child", "teacher")], "teacher"],
  ])(
    "sends the member's reply to the staff account in the latest message when %s",
    (_, thread, staff) => {
      const view = conversationView("child", thread, "Ada", {
        staffSide: false,
        viewPeople: false,
      });
      expect(view.replyTo).toBe(staff);
    },
  );
});

describe("unreadMessages", () => {
  it("counts the unread messages to the reader, the child while a parent acts for them", () => {
    const toChild = msg("teacher", "child");
    const readToChild = { ...msg("teacher", "child"), is_read: true };
    const toParent = msg("teacher", "parent");
    const fromChild = msg("child", "teacher");
    const thread = [toChild, readToChild, toParent, fromChild];

    expect(unreadMessages(thread, "child")).toEqual([toChild]);
    expect(unreadCount(thread, "child")).toBe(1);
    expect(unreadCount(thread, "parent")).toBe(1);
    expect(unreadCount(thread, "someone-else")).toBe(0);
  });
});
