import { test, expect, loginViaUi } from "./helpers.js";

const applicant = (n: number) => ({
  name: `Beta Studio ${n}`,
  email: `beta-studio-${n}@example.com`,
  instruments: "drums",
  student_count: 10,
  current_tools: "",
  teacher_count: 1,
  website: "",
});

test.describe("for teachers beta", () => {
  test("the page carries the copy, the demo link and the repository link", async ({ page }) => {
    await page.goto("/for-teachers");
    await expect(
      page.getByRole("heading", {
        name: "Your studio, your site, your students' music, playable.",
      }),
    ).toBeVisible();
    await expect(page.getByTestId("demo-link")).toHaveAttribute("href", "/");
    await expect(page.getByRole("link", { name: "View the repository" })).toHaveAttribute(
      "href",
      "https://github.com/DanielFGray/dfg.rocks",
    );
  });

  test("the home footer links to the page", async ({ page }) => {
    await page.goto("/");
    await page.waitForLoadState("networkidle");
    await page.locator("footer").getByRole("link", { name: "For teachers" }).click();
    await expect(page).toHaveURL(/\/for-teachers$/);
  });

  test("applications reach staff, and five accepted spots fill the beta", async ({
    page,
    testing,
  }) => {
    await page.goto("/for-teachers");
    await page.waitForLoadState("networkidle");
    await page.getByLabel("Name", { exact: true }).fill("Beta Studio 0");
    await page.getByLabel("Email", { exact: true }).fill("beta-studio-0@example.com");
    await page.getByLabel("Instruments you teach").fill("drums");
    await page.getByLabel("Roughly how many students").fill("10");
    await page.getByLabel("Teachers in your studio").fill("1");
    await page.getByRole("button", { name: "Send application" }).click();
    await expect(page.getByTestId("beta-thanks")).toBeVisible();

    // The other four arrive as the form's own post would send them.
    for (let n = 1; n <= 4; n++) {
      const response = await page.request.post("/api/beta-applications", {
        data: applicant(n),
        headers: { "x-requested-with": "dfg" },
      });
      expect(response.status()).toBe(200);
    }

    await testing.login({ username: "beta_admin", role: "admin" });
    await loginViaUi(page, "beta_admin", "testpassword123");
    await page.goto("/beta-applications");
    await expect(page.getByTestId("beta-count")).toContainText("5 applications, 0 of 5");
    await expect(page.getByText("Beta Studio 0 (beta-studio-0@example.com)")).toBeVisible();

    for (let accepted = 1; accepted <= 5; accepted++) {
      await page.getByRole("button", { name: "Accept", exact: true }).first().click();
      await expect(page.getByTestId("beta-count")).toContainText(`${accepted} of 5 spots accepted`);
    }

    await page.goto("/for-teachers");
    await expect(page.getByTestId("beta-spots-left")).toHaveText("All spots are taken.");
    await expect(page.getByRole("heading", { name: "The beta is full." })).toBeVisible();
    await expect(page.getByRole("button", { name: "Join the waitlist" })).toBeVisible();
  });
});

test.describe("for teachers beta without JavaScript", () => {
  test.use({ javaScriptEnabled: false });

  test("a form post before hydration saves the application and shows the thanks", async ({
    page,
  }) => {
    await page.goto("/for-teachers");
    await page.getByLabel("Name", { exact: true }).fill("Beta Studio 9");
    await page.getByLabel("Email", { exact: true }).fill("beta-studio-9@example.com");
    await page.getByLabel("Instruments you teach").fill("drums");
    await page.getByLabel("Roughly how many students").fill("10");
    await page.getByLabel("Teachers in your studio").fill("1");
    // The earlier test fills the beta, so the button may read "Join the waitlist".
    await page.locator('[data-testid="beta-form"] button[type="submit"]').click();
    await expect(page.getByTestId("beta-thanks")).toBeVisible();
    await expect(page).toHaveURL(/sent=true/);
  });
});
