import { test, expect } from "./helpers.js";

// The public course the migrations seed (see free-course.spec.ts).
const freeCourseId = "b923f9a1-ae77-4daa-b434-67a06a8435a9";

test.describe("free member", () => {
  test("a visitor signs in from the home page and lands on the free dashboard", async ({
    page,
    testing,
  }) => {
    await testing.signInAsGoogle({ email: "test_newcomer@example.com", name: "test_newcomer" });

    await page.goto("/");
    await page.getByRole("link", { name: "Sign in for free lessons" }).click();
    await page.getByTestId("google-oauth").click();

    const home = page.getByTestId("free-dashboard");
    await expect(home).toBeVisible();
    await expect(home.getByRole("link", { name: "Book a lesson" })).toBeVisible();
    // One action is one keyboard stop: a link with no button inside it.
    await expect(home.getByRole("button", { name: "Message the teacher" })).toHaveCount(0);
    await expect(home.getByRole("link", { name: "Contact info" })).toHaveAttribute(
      "href",
      "/#contact",
    );

    for (const id of ["nav-dashboard", "nav-messages", "nav-courses", "nav-settings"]) {
      await expect(page.getByTestId(id)).toBeVisible();
    }
    for (const id of ["nav-assignments", "nav-my-lessons", "nav-my-bills", "nav-family"]) {
      await expect(page.getByTestId(id)).toHaveCount(0);
    }

    await home.locator(`a[href="/courses/${freeCourseId}"]`).click();
    await expect(page).toHaveURL(new RegExp(`/courses/${freeCourseId}$`));

    await page.getByTestId("nav-dashboard").click();
    await page.getByRole("link", { name: "Message the teacher" }).click();
    await expect(page.getByTestId("compose-input")).toBeVisible();
  });

  test("program pages send a free member to the dashboard", async ({ page, testing }) => {
    await testing.login({ username: "test_free_guard", role: null });

    for (const path of [
      "/my-lessons",
      "/assignments",
      "/assignment-notes",
      "/family",
      "/bills",
      "/billing",
      "/lessons",
    ]) {
      await page.goto(path);
      await expect(page, path).toHaveURL(/\/dashboard$/);
    }
  });

  test("a free member whose credit covers the deposit lands on the new lesson", async ({
    page,
    testing,
  }) => {
    await testing.login({ username: "test_free_credit", role: null, name: "Free Credit" });
    await testing.seedStudioRates([
      { location_type: "online", rate_cents: 4500, lesson_duration_minutes: 60 },
    ]);
    await testing.seedCredit({ username: "test_free_credit", amount_cents: 2500 });
    await testing.connectCalendar();

    await page.goto("/book-lesson");
    await page.getByTestId("slot").first().click();
    await page.getByTestId("booking-for-me").click();
    await page.getByRole("button", { name: "Book Lesson" }).click();

    // Booking admitted them; the page they were sent to is one only a member may open.
    await expect(page.getByTestId("my-lesson-card")).toHaveCount(1);
  });
});
