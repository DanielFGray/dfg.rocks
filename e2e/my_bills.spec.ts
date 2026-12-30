import { test, expect } from "./helpers.js";

test.describe("my bills", () => {
  test("a parent who pays for the family sees the family's bills, and no one else's", async ({
    page,
    testing,
  }) => {
    await testing.clear();
    await testing.login({ username: "test_bills_parent", role: "parent", onboarded: true });
    await testing.login({ username: "test_bills_child", role: "student", onboarded: true });
    await testing.login({ username: "test_bills_stranger", role: "student", onboarded: true });
    await testing.seedFamily({
      slug: "bills-family",
      name: "Bills Family",
      owner_username: "test_bills_parent",
    });
    await testing.seedFamilyMembership({
      username: "test_bills_child",
      family_slug: "bills-family",
    });
    await testing.seedBill({ username: "test_bills_parent", total_cents: 5100 });
    await testing.seedBill({ username: "test_bills_stranger", total_cents: 9900 });
    await testing.login({ username: "test_bills_parent", role: "parent", onboarded: true });

    await page.goto("/dashboard");
    await page.getByTestId("nav-my-bills").click();
    await expect(page).toHaveURL(/\/bills$/);
    await expect(page.getByRole("heading", { name: "My bills" })).toBeVisible();
    await expect(page.getByText("$51.00").first()).toBeVisible();
    await expect(page.getByText("$99.00")).toHaveCount(0);
    await expect(page.getByRole("cell", { name: / – / }).first()).toBeVisible();

    await page
      .getByRole("link", { name: /^#\d+$/ })
      .first()
      .click();
    await expect(page).toHaveURL(/\/bills\/[0-9a-f-]{36}$/);
    await expect(page.getByRole("heading", { name: /^Bill #\d+$/ })).toBeVisible();
    await expect(page.getByText(/^Period: .+ – /)).toBeVisible();
  });

  test("an adult student who pays for themself sees their own bills", async ({ page, testing }) => {
    await testing.clear();
    await testing.login({ username: "test_bills_adult", role: "student", onboarded: true });
    await testing.login({ username: "test_bills_other", role: "student", onboarded: true });
    await testing.seedBill({ username: "test_bills_adult", total_cents: 7300 });
    await testing.seedBill({ username: "test_bills_other", total_cents: 8800 });
    await testing.login({ username: "test_bills_adult", role: "student", onboarded: true });

    await page.goto("/dashboard");
    await page.getByTestId("nav-my-bills").click();
    await expect(page).toHaveURL(/\/bills$/);
    await expect(page.getByText("$73.00").first()).toBeVisible();
    await expect(page.getByText("$88.00")).toHaveCount(0);
  });

  test("a child whose parent pays has no My bills link", async ({ page, testing }) => {
    await testing.clear();
    await testing.login({ username: "test_bills_parent2", role: "parent", onboarded: true });
    await testing.login({ username: "test_bills_child2", role: "student", onboarded: true });
    await testing.seedFamily({
      slug: "bills-family-2",
      name: "Bills Family Two",
      owner_username: "test_bills_parent2",
    });
    await testing.seedFamilyMembership({
      username: "test_bills_child2",
      family_slug: "bills-family-2",
    });
    await testing.login({ username: "test_bills_child2", role: "student", onboarded: true });

    await page.goto("/dashboard");
    await expect(page.getByTestId("nav-my-bills")).toHaveCount(0);
  });
});
