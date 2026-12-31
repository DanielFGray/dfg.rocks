import { test, expect, loginViaUi } from "./helpers.js";

test.describe("account link flows", () => {
  test("accept invite page creates an account", async ({ page, testing }) => {
    await testing.login();
    const inviteUrl = await testing.seedInvitation({});

    await page.goto(inviteUrl);
    await page.waitForLoadState("networkidle");

    await expect(page.getByTestId("accept-invite-page")).toBeVisible();
    await expect(page.getByText("Test Family")).toBeVisible();

    await page.getByTestId("accept-invite-name").fill("New Parent");
    await page.getByTestId("accept-invite-username").fill("test_new_parent");
    await page.getByTestId("accept-invite-email").fill("new-parent@test.local");
    await page.getByTestId("accept-invite-password").fill("testpassword123");

    await page.getByTestId("accept-invite-submit").click();
    // A new account starts at onboarding.
    await expect(page.getByTestId("onboarding")).toBeVisible();
  });

  test("accept invite page shows no database text for a malformed link", async ({ page }) => {
    await page.goto("/accept-invite?id=not-an-invitation&code=x");

    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { name: "Invalid Invitation" })).toBeVisible();
    await expect(main).not.toContainText(/uuid|syntax|22P02/i);
  });

  test("confirm delete account page deletes the signed-in account", async ({ page, testing }) => {
    await testing.login({
      username: "test_delete_me",
      role: "student",
      name: "Delete Me",
      email: "delete-me@test.local",
    });

    await loginViaUi(page, "test_delete_me", "testpassword123");

    const deleteUrl = await testing.seedDeleteAccountLink({ username: "test_delete_me" });
    await page.goto(deleteUrl);
    await page.waitForLoadState("networkidle");

    await expect(page.getByTestId("confirm-delete-account-page")).toBeVisible();

    await page.getByTestId("confirm-delete-account-submit").click();
    await expect(page).toHaveURL(/\/$/);
  });

  test("a sign-in link signs in when its button is pressed, and opening it spends nothing", async ({
    page,
    testing,
  }) => {
    await testing.login({ username: "test_link_user", role: "student", name: "Link User" });
    await page.context().clearCookies();
    const url = await testing.magicLink("test_link_user");
    const signedIn = async () =>
      ((await (await page.request.get("/api/me")).json()) as { user: unknown }).user != null;

    // A mail scanner opens the link: the page offers the button and nobody is signed in.
    await page.goto(url);
    await expect(page.getByTestId("magic-login-submit")).toBeVisible();
    expect(await signedIn()).toBe(false);

    // The same link, opened again, still works: the first visit spent nothing. A bill email's
    // link also names the page to open once signed in.
    await page.goto(`${url}&redirect=${encodeURIComponent("/messages")}`);
    await page.getByTestId("magic-login-submit").click();
    await expect(page).toHaveURL(/\/messages/);
    expect(await signedIn()).toBe(true);

    // Now the token is spent.
    await page.context().clearCookies();
    await page.goto(url);
    await page.getByTestId("magic-login-submit").click();
    await expect(page.getByTestId("magic-login-error")).toBeVisible();
    expect(await signedIn()).toBe(false);
  });
});
