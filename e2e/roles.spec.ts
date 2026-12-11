import type { Page } from "@playwright/test";
import { test, expect, loginViaUi } from "./helpers.js";

type StoredMessage = { sender_id: string; recipient_id: string; body: string };

/**
 * Sends `body` from the open thread and returns the message the server stored. Text typed before
 * hydration is reset by it, so this types until Send is enabled. The returned row, not the
 * thread's text (the compose box holds the same words), proves the message was sent.
 */
const sendFromThread = async (page: Page, body: string): Promise<StoredMessage> => {
  await expect(async () => {
    await page.getByTestId("compose-input").fill(body);
    await expect(page.getByTestId("send-btn")).toBeEnabled({ timeout: 500 });
  }).toPass();
  const posted = page.waitForResponse(
    (r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/messages",
  );
  await page.getByTestId("send-btn").click();
  const response = await posted;
  expect(response.ok()).toBe(true);
  return (await response.json()) as StoredMessage;
};

type Role = "admin" | "teacher" | "parent" | "student";

// Which nav links each role sees: the role matrix in app/lib/capabilities.ts.
const navMatrix: Record<Role, { shown: string[]; hidden: string[] }> = {
  admin: {
    shown: ["nav-people", "nav-lessons", "nav-billing", "nav-library", "nav-submissions"],
    hidden: ["nav-my-lessons"],
  },
  teacher: {
    shown: ["nav-people", "nav-my-lessons"],
    hidden: ["nav-lessons", "nav-billing", "nav-library", "nav-submissions"],
  },
  parent: {
    shown: ["nav-my-lessons"],
    hidden: ["nav-people", "nav-lessons", "nav-billing", "nav-library", "nav-submissions"],
  },
  student: {
    shown: ["nav-my-lessons"],
    hidden: ["nav-people", "nav-lessons", "nav-billing", "nav-library", "nav-submissions"],
  },
};

test.describe("role matrix", () => {
  for (const role of Object.keys(navMatrix) as Role[]) {
    test(`${role} sees the nav links its capabilities allow`, async ({ page, testing }) => {
      const username = `test_matrix_${role}`;
      await testing.login({ username, role });
      await loginViaUi(page, username, "testpassword123");
      await expect(page.getByTestId("portal-nav")).toBeVisible();
      for (const id of navMatrix[role].shown) {
        await expect(page.getByTestId(id)).toBeVisible();
      }
      for (const id of navMatrix[role].hidden) {
        await expect(page.getByTestId(id)).toHaveCount(0);
      }
    });
  }

  for (const role of ["parent", "student"] as const) {
    test(`${role} sent from the people page lands on the dashboard`, async ({ page, testing }) => {
      const username = `test_guard_${role}`;
      await testing.login({ username, role });
      await loginViaUi(page, username, "testpassword123");
      await page.goto("/people");
      await expect(page).toHaveURL(/\/dashboard/);
    });
  }

  test("teacher reaches the people page but not billing or a payer's bills", async ({
    page,
    testing,
  }) => {
    await testing.login({ username: "test_guard_teacher", role: "teacher" });
    await loginViaUi(page, "test_guard_teacher", "testpassword123");
    await page.goto("/people");
    await expect(page).toHaveURL(/\/people/);
    await page.goto("/billing");
    await expect(page).toHaveURL(/\/dashboard/);
    await page.goto("/bills");
    await expect(page).toHaveURL(/\/dashboard/);
  });
});

test.describe("message navigation", () => {
  // A conversation belongs to the member (student or parent) on one side; staff share the other.
  // Every staff member sees it under the member's name, and the header links to the member.
  for (const staffRole of ["admin", "teacher"] as const) {
    test(`${staffRole} opens the student from a thread another staff member answered`, async ({
      page,
      testing,
    }) => {
      const viewer = `test_nav_${staffRole}`;
      const other = staffRole === "admin" ? "test_nav_other_teacher" : "test_nav_other_admin";
      await testing.login({ username: viewer, role: staffRole });
      await testing.login({
        username: other,
        role: staffRole === "admin" ? "teacher" : "admin",
        name: "Other Staff",
      });
      await testing.login({
        username: "test_nav_student",
        role: "student",
        name: "Nav Student",
      });
      await testing.seedMessage({
        sender_username: "test_nav_student",
        recipient_username: other,
        body: "Question for the other staff member",
      });
      await testing.seedMessage({
        sender_username: other,
        recipient_username: "test_nav_student",
        body: "Reply from the other staff member",
      });
      await testing.seedMessage({
        sender_username: "test_nav_student",
        recipient_username: viewer,
        body: "Question for the viewer",
      });
      await loginViaUi(page, viewer, "testpassword123");

      await page.goto("/messages");
      const list = page.getByRole("grid", { name: "Conversations" });
      await expect(list.getByRole("row")).toHaveCount(1);
      await expect(list.getByRole("row", { name: /Nav Student/ })).toBeVisible();
      const thread = page.getByTestId("message-thread");
      await expect(thread.getByText("Question for the other staff member")).toBeVisible();
      await expect(thread.getByText("Reply from the other staff member")).toBeVisible();
      await expect(thread.getByText("Question for the viewer")).toBeVisible();

      const header = page.getByRole("heading", { name: "Nav Student" });
      await header.getByRole("link", { name: "Nav Student" }).click();
      await expect(page).toHaveURL(/\/people\//);
      await expect(page.getByRole("heading", { level: 1, name: "Nav Student" })).toBeVisible();
    });
  }

  test("a student's thread holds both directions and names the teacher without a link", async ({
    page,
    testing,
  }) => {
    await testing.login({
      username: "test_nav_teacher",
      role: "teacher",
      name: "Nav Teacher",
    });
    await testing.login({
      username: "test_nav_student",
      role: "student",
      name: "Nav Student",
    });
    await testing.seedMessage({
      sender_username: "test_nav_student",
      recipient_username: "test_nav_teacher",
      body: "Hello teacher",
    });
    await testing.seedMessage({
      sender_username: "test_nav_teacher",
      recipient_username: "test_nav_student",
      body: "Hello student",
    });
    await loginViaUi(page, "test_nav_student", "testpassword123");
    await page.goto("/messages");
    const header = page.getByRole("heading", { name: "Teacher" });
    await expect(header).toBeVisible();
    await expect(header.getByRole("link")).toHaveCount(0);
    await expect(page.getByText("Hello teacher")).toBeVisible();
    await expect(page.getByText("Hello student")).toBeVisible();
  });

  test("a student's reply goes to the staff member who wrote, not another staff account", async ({
    page,
    testing,
  }) => {
    // The admin exists first, so a server-chosen recipient would likely be the admin.
    await testing.login({ username: "test_nav_admin", role: "admin", name: "Nav Admin" });
    await testing.login({ username: "test_nav_teacher", role: "teacher", name: "Nav Teacher" });
    await testing.login({ username: "test_nav_student", role: "student", name: "Nav Student" });
    await testing.seedMessage({
      sender_username: "test_nav_teacher",
      recipient_username: "test_nav_student",
      body: "Practice the scale this week",
    });
    await loginViaUi(page, "test_nav_student", "testpassword123");
    await page.goto("/messages");
    const inbox = (await (
      await page.request.get(new URL("/api/messages", page.url()).toString())
    ).json()) as StoredMessage[];
    const teacherId = inbox.find((m) => m.body === "Practice the scale this week")?.sender_id;
    expect(teacherId).toBeDefined();

    const reply = await sendFromThread(page, "Will do");
    expect(reply.recipient_id).toBe(teacherId);
  });

  test("a parent acting for a child sees the child's thread and replies to staff", async ({
    page,
    testing,
  }) => {
    // The admin exists first, so a server-chosen recipient would likely be the admin.
    await testing.login({ username: "test_nav_admin", role: "admin", name: "Nav Admin" });
    await testing.login({
      username: "test_nav_teacher",
      role: "teacher",
      name: "Nav Teacher",
    });
    await testing.login({
      username: "test_nav_parent",
      role: "parent",
      name: "Nav Parent",
    });
    await testing.seedFamily({
      slug: "test-nav-family",
      owner_username: "test_nav_parent",
    });
    await loginViaUi(page, "test_nav_parent", "testpassword123");
    // Creating a child makes it the session's active student.
    const res = await page.request.post(new URL("/api/create-child", page.url()).toString(), {
      data: { name: "Test Nav Child" },
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "dfg",
      },
    });
    expect(res.status()).toBe(200);
    const child = (await res.json()) as { id: string; username: string };

    await testing.seedMessage({
      sender_username: child.username,
      recipient_username: "test_nav_teacher",
      body: "Question from the child",
    });
    await testing.seedMessage({
      sender_username: "test_nav_teacher",
      recipient_username: child.username,
      body: "Answer from the teacher",
    });

    await page.goto("/messages");
    const header = page.getByRole("heading", { name: "Teacher" });
    await expect(header).toBeVisible();
    await expect(header.getByRole("link")).toHaveCount(0);
    await expect(page.getByText("Question from the child")).toBeVisible();
    await expect(page.getByText("Answer from the teacher")).toBeVisible();

    const reply = await sendFromThread(page, "Follow-up from the parent");
    expect(reply.sender_id).toBe(child.id);

    // The reply goes from the child to staff, so the teacher sees it in the child's conversation.
    await loginViaUi(page, "test_nav_teacher", "testpassword123");
    await page.goto("/messages");
    const list = page.getByRole("grid", { name: "Conversations" });
    await expect(list.getByRole("row")).toHaveCount(1);
    await expect(list.getByRole("row", { name: /Test Nav Child/ })).toBeVisible();
    await expect(
      page.getByTestId("message-thread").getByText("Follow-up from the parent"),
    ).toBeVisible();
    const sent = (await (
      await page.request.get(new URL("/api/messages", page.url()).toString())
    ).json()) as Array<{
      sender_id: string;
      recipient_id: string;
      body: string;
    }>;
    const me = (await (
      await page.request.get(new URL("/api/me", page.url()).toString())
    ).json()) as { user: { id: string } };
    // The teacher answered last, so the reply goes to the teacher, not to the other staff account.
    expect(sent.find((m) => m.body === "Follow-up from the parent")).toMatchObject({
      sender_id: child.id,
      recipient_id: me.user.id,
    });
    await page.getByRole("heading", { name: "Test Nav Child" }).getByRole("link").click();
    await expect(page.getByRole("heading", { level: 1, name: "Test Nav Child" })).toBeVisible();
  });
});
