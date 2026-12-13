import path from "node:path";
import { test, expect, loginViaUi } from "./helpers.js";
import type { Page } from "@playwright/test";

type Child = { id: string; username: string };

const notationFixturePath = path.join(process.cwd(), "e2e", "fixtures", "fixture-score.musicxml");

const JSON_HEADERS = { "Content-Type": "application/json", "X-Requested-With": "dfg" };

const createChild = async (page: Page, name: string): Promise<Child> => {
  const res = await page.request.post(new URL("/api/create-child", page.url()).toString(), {
    data: { name },
    headers: JSON_HEADERS,
  });
  expect(res.status()).toBe(200);
  return res.json();
};

/** Posts as the session's active student, so the server attributes the write to that child. */
const postAsActiveStudent = async (page: Page, path: string, data: unknown) => {
  const res = await page.request.post(new URL(path, page.url()).toString(), {
    data,
    headers: JSON_HEADERS,
  });
  expect(res.ok(), `POST ${path} failed: ${await res.text()}`).toBe(true);
};

/**
 * Creating a child makes it the session's active student, so a fresh login (a session with no
 * active student) is the parent's starting point: it shows the student cards.
 */
const loginAsParentWithTwoChildren = async (page: Page) => {
  await loginViaUi(page, "test_parent_parity", "testpassword123");
  const one = await createChild(page, "Ada Parity");
  const two = await createChild(page, "Ben Parity");
  await loginViaUi(page, "test_parent_parity", "testpassword123");
  return { one, two };
};

/**
 * Picks a student from the cards a parent sees with none active. The dashboard shows before and
 * after the switch, so this waits for the nav switcher, which shows the server's active student.
 */
const switchViaCard = async (page: Page, student: Child, name: string) => {
  await page.getByTestId(`switch-to-${student.id}`).click();
  await expect(page.locator('[data-testid="student-switcher"]:visible')).toContainText(name);
};

/** The nav switcher is the way to change student once one is active; the cards show only with none. */
const switchViaNav = async (page: Page, student: Child, name: string) => {
  await page.locator('[data-testid="student-switcher"]:visible').click();
  await page.getByTestId(`select-option-${student.id}`).click();
  await expect(page.locator('[data-testid="student-switcher"]:visible')).toContainText(name);
};

/** The parent's own user id, which is the other party in the parity messages. */
const currentUserId = async (page: Page): Promise<string> => {
  const res = await page.request.get(new URL("/api/me", page.url()).toString());
  expect(res.ok()).toBe(true);
  return ((await res.json()) as { user: { id: string } }).user.id;
};

test.describe("active-student switching parity", () => {
  test.beforeEach(async ({ testing }) => {
    await testing.clear();
    // Create a parent with two students
    await testing.login({
      username: "test_parent_parity",
      role: "parent",
      email: "parent_parity@test.local",
      name: "Test Parent",
    });
    await testing.seedFamily({
      slug: "parity-family",
      name: "Parity Family",
      owner_username: "test_parent_parity",
    });

    await testing.login({
      username: "student_one",
      role: "student",
      email: "student_one@test.local",
      name: "Student One",
    });
    await testing.seedFamilyMembership({
      username: "student_one",
      family_slug: "parity-family",
    });

    await testing.login({
      username: "student_two",
      role: "student",
      email: "student_two@test.local",
      name: "Student Two",
    });
    await testing.seedFamilyMembership({
      username: "student_two",
      family_slug: "parity-family",
    });
  });

  test("parent can switch between children and see correct dashboard data", async ({ page }) => {
    const { one, two } = await loginAsParentWithTwoChildren(page);

    // Should show ParentDashboard initially (no active student)
    await expect(page.getByText("Your Students")).toBeVisible();
    await expect(page.getByTestId(`student-card-${one.id}`)).toBeVisible();
    await expect(page.getByTestId(`student-card-${two.id}`)).toBeVisible();

    // Switch to Ada; the greeting uses the active child's first name
    await switchViaCard(page, one, "Ada Parity");
    await expect(page.getByText("Welcome back, Ada")).toBeVisible();
    await expect(page.getByText("No upcoming lessons")).toBeVisible();

    // Switch to Ben
    await switchViaNav(page, two, "Ben Parity");
    await expect(page.getByTestId("dashboard")).toBeVisible();
    await expect(page.getByText("Welcome back, Ben")).toBeVisible();
    await expect(page.getByText("Welcome back, Ada")).not.toBeVisible();
    await expect(page.getByText("No upcoming lessons")).toBeVisible();
  });

  test("parent switching children updates courses page", async ({ page, testing }) => {
    const { one, two } = await loginAsParentWithTwoChildren(page);

    // Seed courses for each student
    await testing.seedCourse({
      title: "Piano Basics",
      instrument: "piano",
    });
    await testing.enroll(one.username, "Piano Basics");

    await testing.seedCourse({
      title: "Guitar Fundamentals",
      instrument: "guitar",
    });
    await testing.enroll(two.username, "Guitar Fundamentals");

    // Switch to Ada
    await switchViaCard(page, one, "Ada Parity");
    await page.goto("/courses");
    await expect(page.getByTestId("courses")).toBeVisible();
    await expect(page.getByText("Piano Basics")).toBeVisible();
    await expect(page.getByText("Guitar Fundamentals")).not.toBeVisible();

    // Switch to Ben
    await switchViaNav(page, two, "Ben Parity");
    await page.goto("/courses");
    await expect(page.getByTestId("courses")).toBeVisible();
    await expect(page.getByText("Guitar Fundamentals")).toBeVisible();
    await expect(page.getByText("Piano Basics")).not.toBeVisible();
  });

  test("parent switching children updates messages page", async ({ page, testing }) => {
    // A parent acting for a child may message only staff, so the teacher is the recipient.
    await testing.login({ username: "test_teacher_parity", role: "teacher", name: "Test Teacher" });
    await page.goto("/login");
    const teacherId = await currentUserId(page);

    const { one, two } = await loginAsParentWithTwoChildren(page);

    // Each child writes to the teacher while active, so each message belongs to one child.
    await switchViaCard(page, one, "Ada Parity");
    await postAsActiveStudent(page, "/api/messages", {
      recipient_id: teacherId,
      body: "Message from Ada",
    });

    await switchViaNav(page, two, "Ben Parity");
    await postAsActiveStudent(page, "/api/messages", {
      recipient_id: teacherId,
      body: "Message from Ben",
    });

    await page.goto("/messages");
    await expect(page.getByTestId("messages")).toBeVisible();
    await expect(page.getByText("Message from Ben")).toBeVisible();
    await expect(page.getByText("Message from Ada")).not.toBeVisible();

    await switchViaNav(page, one, "Ada Parity");
    await page.goto("/messages");
    await expect(page.getByTestId("messages")).toBeVisible();
    await expect(page.getByText("Message from Ada")).toBeVisible();
    await expect(page.getByText("Message from Ben")).not.toBeVisible();
  });

  test("a student's sent message is not an unread message on their dashboard", async ({
    page,
    testing,
  }) => {
    await testing.login({ username: "test_teacher_parity", role: "teacher", name: "Test Teacher" });
    await page.goto("/login");
    const teacherId = await currentUserId(page);
    await testing.login({ username: "test_student_unread", role: "student", name: "Test Student" });
    await loginViaUi(page, "test_student_unread", "testpassword123");
    await postAsActiveStudent(page, "/api/messages", {
      recipient_id: teacherId,
      body: "A message I sent",
    });
    await page.reload();
    await expect(page.getByTestId("dashboard")).toBeVisible();
    await expect(page.getByText("A message I sent")).not.toBeVisible();
    await expect(page.getByText("New Messages")).not.toBeVisible();
    await page.goto("/messages");
    await expect(page.getByText("A message I sent")).toBeVisible();
  });

  test("a parent acting for a child reads and clears the child's unread message", async ({
    page,
    testing,
  }) => {
    await testing.login({ username: "test_teacher_parity", role: "teacher", name: "Test Teacher" });
    const { one, two } = await loginAsParentWithTwoChildren(page);
    await testing.seedMessage({
      sender_username: "test_teacher_parity",
      recipient_username: one.username,
      body: "Practise your scales",
    });
    await testing.seedMessage({
      sender_username: "test_teacher_parity",
      recipient_username: two.username,
      body: "Bring your book",
    });
    const navUnread = page.getByTestId("portal-nav").getByTestId("nav-messages-unread");

    // The nav count and the dashboard both count the child's message, not the parent's.
    await switchViaCard(page, one, "Ada Parity");
    await page.goto("/dashboard");
    await expect(page.getByText("New Messages")).toBeVisible();
    await expect(navUnread).toHaveText("1");

    // Opening the thread marks it read for the child, and it stays read.
    await page.goto("/messages");
    await expect(page.getByText("Practise your scales")).toBeVisible();
    await expect(navUnread).toHaveCount(0);
    await page.reload();
    await expect(page.getByText("Practise your scales")).toBeVisible();
    await expect(navUnread).toHaveCount(0);
    await page.goto("/dashboard");
    await expect(page.getByText("New Messages")).not.toBeVisible();

    // Switching to Ben shows Ben's unread message, not Ada's cleared count, with no reload.
    await switchViaNav(page, two, "Ben Parity");
    await expect(navUnread).toHaveText("1");
    await switchViaNav(page, one, "Ada Parity");
    await expect(navUnread).toHaveCount(0);
  });

  test("practice log shows only on the dashboard of the child who logged it", async ({
    page,
    testing,
  }) => {
    const { one, two } = await loginAsParentWithTwoChildren(page);
    const title = "Test: Parity Practice Material";
    // assignMaterial needs notation tracks, so the material carries the shared score fixture.
    const materialId = await testing.seedMaterial({
      title,
      original_filename: "fixture-score.musicxml",
      mime_type: "application/octet-stream",
      source_file_path: notationFixturePath,
      visibility: "course",
    });
    await testing.assignMaterial(one.username, title, 0);

    await switchViaCard(page, one, "Ada Parity");
    await postAsActiveStudent(page, "/api/practice-logs", {
      material_id: materialId,
      rating: 4,
      duration_minutes: 37,
    });
    await page.reload();
    await expect(page.getByText("4/5 ★")).toBeVisible();
    await expect(page.getByText("37 min")).toBeVisible();

    await switchViaNav(page, two, "Ben Parity");
    await expect(page.getByText("No practice logged yet")).toBeVisible();
    await expect(page.getByText("37 min")).not.toBeVisible();
  });

  test("parent sees unavailable booking when Google Calendar is disconnected", async ({ page }) => {
    const { two } = await loginAsParentWithTwoChildren(page);

    // The booking student selector renders only when Google Calendar is connected, so this test
    // covers that the page loads with the unavailable notice for each child, not the selector.
    await page.goto("/book-lesson");
    await expect(page.getByTestId("book-lesson")).toBeVisible();
    await expect(
      page.getByText(
        "Online booking is unavailable right now. Please contact your teacher to book a lesson.",
      ),
    ).toBeVisible();

    // Switch to Ben through the nav switcher
    await switchViaNav(page, two, "Ben Parity");

    // Go back to book-lesson
    await page.goto("/book-lesson");
    await expect(page.getByTestId("book-lesson")).toBeVisible();
    await expect(
      page.getByText(
        "Online booking is unavailable right now. Please contact your teacher to book a lesson.",
      ),
    ).toBeVisible();
  });
});
