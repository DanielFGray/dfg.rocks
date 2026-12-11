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
      const username = `matrix_${role}`;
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
      const username = `guard_${role}`;
      await testing.login({ username, role });
      await loginViaUi(page, username, "testpassword123");
      await page.goto("/people");
      await expect(page).toHaveURL(/\/dashboard/);
    });
  }

  test("teacher reaches the people page but not billing", async ({ page, testing }) => {
    await testing.login({ username: "guard_teacher", role: "teacher" });
    await loginViaUi(page, "guard_teacher", "testpassword123");
    await page.goto("/people");
    await expect(page).toHaveURL(/\/people/);
    await page.goto("/billing");
    await expect(page).toHaveURL(/\/dashboard/);
  });
});

test.describe("message navigation", () => {
  for (const staffRole of ["admin", "teacher"] as const) {
    test(`${staffRole} sees a link to the student in the thread header`, async ({
      page,
      testing,
    }) => {
      const staff = `nav_${staffRole}`;
      await testing.login({ username: staff, role: staffRole });
      await testing.login({ username: "nav_student", role: "student", name: "Nav Student" });
      await testing.seedMessage({
        sender_username: "nav_student",
        recipient_username: staff,
        body: "Question from the student",
      });
      await testing.login({ username: staff, role: staffRole });

      await page.goto("/messages");
      const header = page.getByRole("heading", { name: "Nav Student" });
      await expect(header).toBeVisible();
      await header.getByRole("link", { name: "Nav Student" }).click();
      await expect(page).toHaveURL(/\/people\//);
    });
  }

  test("a student's thread header names the teacher without a link", async ({ page, testing }) => {
    await testing.login({ username: "nav_staff", role: "admin" });
    await testing.login({ username: "nav_student_two", role: "student", name: "Nav Student Two" });
    await testing.seedMessage({
      sender_username: "nav_student_two",
      recipient_username: "nav_staff",
      body: "Hello teacher",
    });
    await loginViaUi(page, "nav_student_two", "testpassword123");
    await page.goto("/messages");
    const header = page.getByRole("heading", { name: "Teacher" });
    await expect(header).toBeVisible();
    await expect(header.getByRole("link")).toHaveCount(0);
  });
});
