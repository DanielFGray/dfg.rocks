import { test, expect, loginViaUi } from "./helpers.js";

/**
 * The browser path of claiming an invited account. The login link, password reset, signup
 * refusal and the accounts that are never claimed are covered in server/test/api.test.ts.
 */
test("Google sign-in with the invited email claims the account and starts onboarding", async ({
  page,
  testing,
}) => {
  await testing.login();
  await loginViaUi(page, "test_admin", "testpassword123");
  await page.getByTestId("nav-people").click();
  await page.getByTestId("invite-student").click();
  const form = page.getByTestId("invite-form");
  await form.getByLabel("Name").fill("Test Claim");
  await form.getByLabel("Email").fill("test-claim@test.local");
  await form.getByRole("button", { name: "Send Invite" }).click();
  await expect(page.getByTestId("invite-sent")).toBeVisible();
  await page.goto("about:blank");
  await page.context().clearCookies({ name: "session" });

  await testing.signInAsGoogle({ email: "test-claim@test.local", name: "Google Name" });
  await page.goto("/login");
  await page.getByTestId("google-oauth").click();

  await expect(page.getByTestId("onboarding-step-welcome")).toBeVisible({ timeout: 15_000 });
  const me = await (await page.request.get("/api/me")).json();
  expect(me.user).toMatchObject({ username: "Test_Claim", role: "student", is_verified: true });
});
