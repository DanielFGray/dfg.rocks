import { test, expect, loginViaUi } from "./helpers.js";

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

  test("a parent acting for a child sees the child's thread and replies to staff", async ({
    page,
    testing,
  }) => {
    await testing.login({
      username: "test_nav_teacher",
      role: "teacher",
      name: "Nav Teacher",
    });
    // A second staff account: the server may send the member's reply to either.
    await testing.login({ username: "test_nav_admin", role: "admin", name: "Nav Admin" });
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

    await page.getByTestId("compose-input").fill("Follow-up from the parent");
    await page.getByTestId("send-btn").click();
    await expect(page.getByText("Follow-up from the parent")).toBeVisible();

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
    const reply = sent.find((m) => m.body === "Follow-up from the parent");
    expect(reply?.sender_id).toBe(child.id);
    // The server picks the staff recipient of a member's reply, so any staff account will do.
    const recipient = (await (
      await page.request.get(
        new URL(`/api/admin/people/${reply?.recipient_id}`, page.url()).toString(),
      )
    ).json()) as { role: string };
    expect(["admin", "teacher"]).toContain(recipient.role);
    await page.getByRole("heading", { name: "Test Nav Child" }).getByRole("link").click();
    await expect(page.getByRole("heading", { level: 1, name: "Test Nav Child" })).toBeVisible();
  });
});
