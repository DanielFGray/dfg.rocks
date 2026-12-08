import type { Page } from "@playwright/test";
import { test, expect } from "./helpers.js";

/** Clicks Save and waits for the server to answer, so a later step sees the saved settings. */
async function saveMileageSettings(page: Page) {
  const saved = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/admin/mileage-settings") &&
      response.request().method() === "PUT",
  );
  await page.getByTestId("save-mileage-settings").click();
  expect((await saved).ok()).toBe(true);
}

// OpenRouteService is faked in E2E runs: an address that says "6 miles away" is six miles one way,
// and the home base text without a distance is the origin (server/services/openRouteServiceFake.ts).

test.describe("home addresses and miles", () => {
  test("admin sets the home base, free radius and rate", async ({ page, testing }) => {
    await testing.clear();
    await testing.login();
    await page.goto("/settings");

    const settings = page.getByTestId("mileage-settings");
    await expect(settings).toContainText("sent to OpenRouteService");
    await page.getByTestId("mileage-home-base-input").fill("1 Example Plaza");
    await page.getByTestId("mileage-free-radius-input").fill("10");
    await page.getByTestId("mileage-rate-input").fill("0.70");
    await saveMileageSettings(page);

    await page.reload();
    await expect(page.getByTestId("mileage-home-base-input")).toHaveValue("1 Example Plaza");
    await expect(page.getByTestId("mileage-free-radius-input")).toHaveValue("10");
    await expect(page.getByTestId("mileage-rate-input")).toHaveValue("0.70");
  });

  test("a student saves an address, the worker stores the miles, and staff override them", async ({
    page,
    testing,
  }) => {
    await testing.clear();
    await testing.login();
    await page.goto("/settings");
    await page.getByTestId("mileage-home-base-input").fill("1 Example Plaza");
    await saveMileageSettings(page);

    await testing.login({ username: "test_home_student", role: "student", name: "Home Student" });
    await page.goto("/settings");
    await expect(page.getByTestId("home-address-card")).toContainText("sent to OpenRouteService");
    await page.getByTestId("home-address-input").fill("123 Example St, 6 miles away");
    await page.getByTestId("save-home-address").click();
    const miles = page.getByTestId("home-address-miles");
    await expect(miles).toHaveText("Round trip: 12.0 mi");
    // Staff's controls are not on the student's own card.
    await expect(page.getByTestId("home-address-miles-input")).toHaveCount(0);

    // Staff see the same address on the person page, and replace the miles.
    await testing.login();
    await page.goto("/people");
    await page.getByText("Home Student").click();
    await expect(page.getByTestId("home-address-input")).toHaveValue(
      "123 Example St, 6 miles away",
    );
    await page.getByTestId("home-address-miles-input").fill("3");
    await page.getByTestId("save-home-address-miles").click();
    await expect(page.getByTestId("home-address-miles")).toHaveText(
      "Round trip: 3.0 mi (set by staff)",
    );

    // A new address drops the override, and the worker computes the new one.
    await page.getByTestId("home-address-input").fill("9 Example Ln, 2.5 miles away");
    await page.getByTestId("save-home-address").click();
    await expect(page.getByTestId("home-address-miles")).toHaveText("Round trip: 5.0 mi");
    await expect(page.getByTestId("home-address-miles-input")).toHaveValue("");
  });

  test("an address OpenRouteService cannot find is reported", async ({ page, testing }) => {
    await testing.clear();
    await testing.login();
    await page.goto("/settings");
    await page.getByTestId("mileage-home-base-input").fill("1 Example Plaza");
    await saveMileageSettings(page);

    await testing.login({ username: "test_home_lost", role: "student" });
    await page.goto("/settings");
    await page.getByTestId("home-address-input").fill("Nowhere Road");
    await page.getByTestId("save-home-address").click();
    await expect(page.getByTestId("home-address-miles")).toContainText("could not find");
  });

  test("a parent saves an address for a child in the family", async ({ page, testing }) => {
    await testing.clear();
    await testing.login();
    await page.goto("/settings");
    await page.getByTestId("mileage-home-base-input").fill("1 Example Plaza");
    await saveMileageSettings(page);

    const slug = "home-address-family";
    await testing.login({ username: "test_home_parent", role: "parent" });
    await testing.seedFamily({ slug, name: "Home Address Family" });
    await testing.seedFamilyMembership({
      username: "test_home_parent",
      family_slug: slug,
      is_owner: true,
      is_billing_contact: true,
    });
    await testing.login({ username: "test_home_child", role: "student", name: "Home Child" });
    await testing.seedFamilyMembership({ username: "test_home_child", family_slug: slug });

    await testing.login({ username: "test_home_parent", role: "parent" });
    await page.goto("/family");
    const card = page.locator("[data-testid^='home-address-']", { hasText: "Home Child" });
    await card.getByTestId("home-address-input").fill("55 Example Blvd, 4 miles away");
    await card.getByTestId("save-home-address").click();
    await expect(card.getByTestId("home-address-miles")).toHaveText("Round trip: 8.0 mi");
  });
});
