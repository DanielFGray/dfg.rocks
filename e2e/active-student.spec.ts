import type { Page } from "@playwright/test";
import { test, expect, loginViaUi } from "./helpers.js";

// Fixture identities and data must match testing.clear(), which deletes only
// usernames like "test_%", family slugs like "test-%" and titles like "Test:%".
const PASSWORD = "testpassword123";

const PARENT = {
  username: "test_parent_parity",
  password: PASSWORD,
  role: "parent" as const,
  email: "parent_parity@test.local",
  name: "Test Parent",
};

const ALICE = {
  username: "test_student_one",
  password: PASSWORD,
  role: "student" as const,
  email: "test_student_one@test.local",
  name: "Alice Parity",
};

const BOB = {
  username: "test_student_two",
  password: PASSWORD,
  role: "student" as const,
  email: "test_student_two@test.local",
  name: "Bob Parity",
};

const TEACHER = {
  username: "test_teacher_parity",
  password: PASSWORD,
  role: "teacher" as const,
  email: "test_teacher_parity@test.local",
  name: "Test Teacher",
};

type FamilyStudent = { id: string; username: string; name: string };

test.beforeEach(async ({ testing }) => {
  // The testing fixture clears the database before each test, so this seeds a
  // parent with two children in one family from scratch every time.
  await testing.login(PARENT);
  await testing.seedFamily({
    slug: "test-parity-family",
    name: "Test Parity Family",
    owner_username: PARENT.username,
  });
  for (const student of [ALICE, BOB]) {
    await testing.login(student);
    await testing.seedFamilyMembership({
      username: student.username,
      family_slug: "test-parity-family",
    });
  }
});

/** Log the parent in through the UI and read the family's students from the
 * same /api/me the app itself uses, so clicks and API calls target real
 * student ids instead of ids remembered from an earlier test. */
async function loginParent(page: Page) {
  await loginViaUi(page, PARENT.username, PASSWORD);
  const res = await page.request.get(new URL("/api/me", page.url()).toString());
  expect(res.ok(), `GET /api/me failed: ${res.status()}`).toBe(true);
  const me = (await res.json()) as { familyStudents: FamilyStudent[] };
  const byUsername = (student: typeof ALICE | typeof BOB): FamilyStudent => {
    const found = me.familyStudents.find((s) => s.username === student.username);
    expect(found, `student ${student.username} missing from /api/me`).toBeTruthy();
    return found!;
  };
  return { alice: byUsername(ALICE), bob: byUsername(BOB) };
}

/** Switch the active child from /dashboard using the nav switcher and wait
 * until the student dashboard greets the new child — by then the session has
 * switched, so later SSR requests see the new child's data. */
async function switchToStudent(page: Page, student: { id: string; name: string }) {
  await page.goto("/dashboard");
  await page.getByTestId("student-switcher").click();
  await page.getByTestId(`select-option-${student.id}`).click();
  await expect(page.getByText(`Welcome back, ${student.name.split(" ")[0]}`)).toBeVisible();
}

test("parent switching children sees each child's dashboard, practice, and assignments", async ({
  page,
  testing,
}) => {
  const { alice, bob } = await loginParent(page);

  // A material assigned to Alice only, and a practice log only Alice logged.
  const materialId = await testing.seedMaterial({ title: "Test: Parity Scales" });
  await testing.assignMaterial(ALICE.username, "Test: Parity Scales");
  await testing.login(ALICE);
  const logRes = await page.request.post(new URL("/api/practice-logs", page.url()).toString(), {
    data: { material_id: materialId, rating: 4, duration_minutes: 20 },
    headers: { "X-Requested-With": "dfg" },
  });
  expect(logRes.ok(), `create practice log failed: ${await logRes.text()}`).toBe(true);

  await loginViaUi(page, PARENT.username, PASSWORD);

  // Not acting yet: the parent picker lists both children.
  await expect(page.getByText("Your Students")).toBeVisible();
  await expect(page.getByTestId(`student-card-${alice.id}`)).toBeVisible();
  await expect(page.getByTestId(`student-card-${bob.id}`)).toBeVisible();

  // First switch uses the picker button on the parent dashboard.
  await page.getByTestId(`switch-to-${alice.id}`).click();
  await expect(page.getByText("Welcome back, Alice")).toBeVisible();
  // Alice's practice log renders with her rating and duration.
  await expect(page.getByText("4/5 ★")).toBeVisible();
  await expect(page.getByText("20 min")).toBeVisible();
  await expect(page.getByText("No upcoming lessons")).toBeVisible();

  // Acting as Alice now; switch to Bob through the nav switcher.
  await switchToStudent(page, bob);
  await expect(page.getByText("No practice logged yet")).toBeVisible();
  await expect(page.getByText("Test: Parity Scales")).not.toBeVisible();
});

test("parent switching children updates the courses page", async ({ page, testing }) => {
  const { alice, bob } = await loginParent(page);

  await testing.seedCourse({ title: "Test: Parity Piano", instrument: "piano" });
  await testing.enroll(ALICE.username, "Test: Parity Piano");
  await testing.seedCourse({ title: "Test: Parity Guitar", instrument: "guitar" });
  await testing.enroll(BOB.username, "Test: Parity Guitar");

  await switchToStudent(page, alice);
  await page.goto("/courses");
  await expect(page.getByTestId("courses")).toBeVisible();
  await expect(page.getByText("Test: Parity Piano")).toBeVisible();
  await expect(page.getByText("Test: Parity Guitar")).not.toBeVisible();

  await switchToStudent(page, bob);
  await page.goto("/courses");
  await expect(page.getByTestId("courses")).toBeVisible();
  await expect(page.getByText("Test: Parity Guitar")).toBeVisible();
  await expect(page.getByText("Test: Parity Piano")).not.toBeVisible();
});

test("parent switching children updates the messages page", async ({ page, testing }) => {
  const { alice, bob } = await loginParent(page);

  // The teacher messages each child through the real messages API.
  await testing.login(TEACHER);
  for (const [student, body] of [
    [alice, "Parity message for Alice"],
    [bob, "Parity message for Bob"],
  ] as const) {
    const res = await page.request.post(new URL("/api/messages", page.url()).toString(), {
      data: { recipient_id: student.id, body },
      headers: { "X-Requested-With": "dfg" },
    });
    expect(res.ok(), `create message failed: ${await res.text()}`).toBe(true);
  }

  await loginViaUi(page, PARENT.username, PASSWORD);

  await switchToStudent(page, alice);
  await page.goto("/messages");
  await expect(page.getByTestId("messages")).toBeVisible();
  await expect(page.getByText("Parity message for Alice")).toBeVisible();
  await expect(page.getByText("Parity message for Bob")).not.toBeVisible();

  await switchToStudent(page, bob);
  await page.goto("/messages");
  await expect(page.getByTestId("messages")).toBeVisible();
  await expect(page.getByText("Parity message for Bob")).toBeVisible();
  await expect(page.getByText("Parity message for Alice")).not.toBeVisible();
});

test("switching children resets booking state", async ({ page }) => {
  const { alice, bob } = await loginParent(page);

  await page.goto("/book-lesson");
  await expect(page.getByTestId("book-lesson")).toBeVisible();

  // Pick Bob manually in the booking form.
  await page.getByTestId("booking-student").click();
  await page.getByTestId(`select-option-${bob.id}`).click();
  await expect(page.getByTestId("booking-student")).toContainText("Bob");

  // Switch the active child to Alice; the booking form must follow.
  await switchToStudent(page, alice);
  await page.goto("/book-lesson");
  await expect(page.getByTestId("book-lesson")).toBeVisible();
  await expect(page.getByTestId("booking-student")).toContainText("Alice");
});
