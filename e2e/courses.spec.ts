import { test, expect, loginViaUi } from "./helpers.js";

test.describe("courses", () => {
  test("admin sees seeded course", async ({ page, testing }) => {
    await testing.login();
    await testing.seedCourse({
      title: "Test: Guitar Fundamentals",
      instrument: "Guitar",
      description: "Learn the basics of guitar",
    });

    await loginViaUi(page, "test_admin", "testpassword123");
    await page.getByTestId("nav-courses").click();
    await expect(page.getByTestId("courses")).toBeVisible();
    await expect(page.getByText("Test: Guitar Fundamentals")).toBeVisible();
  });

  test.describe("expired session on a private course page", () => {
    test.use({ expectRefusedApi: ["/api/admin/modules/"] });

    test("reaches the login form without redirecting back", async ({ page, context, testing }) => {
      await testing.login();
      const courseId = await testing.seedCourse({
        title: "Test: Private Course",
        instrument: "Guitar",
      });

      await loginViaUi(page, "test_admin", "testpassword123");
      await page.getByTestId("nav-courses").click();
      await page.getByRole("link", { name: /Test: Private Course/ }).click();
      await expect(page.getByRole("heading", { name: "Test: Private Course" })).toBeVisible();

      // Create a module first so we can trigger an onSettled refetch after the session ends.
      await page.getByRole("button", { name: "Add Module" }).first().click();
      const form = page.getByTestId("module-form");
      await form.getByLabel("Title").fill("Test: Session Module");
      await form.getByRole("button", { name: "Create & Edit" }).click();
      await expect(page.getByLabel("Module Title")).toHaveValue("Test: Session Module");
      await page.getByRole("link", { name: /Back to Course/ }).click();
      await expect(page.getByRole("heading", { name: "Test: Private Course" })).toBeVisible();

      // End the session while both auth and course caches are warm.
      await context.clearCookies();
      await page.getByRole("button", { name: "Delete" }).first().click();
      await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();

      await expect(page).toHaveURL(new RegExp(`/login\\?redirect=.*${courseId}`));
      await expect(page.getByLabel("Email")).toBeVisible();
    });
  });
});
