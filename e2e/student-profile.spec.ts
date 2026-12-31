import { test, expect, loginViaUi } from "./helpers.js";

test("a student edits their profile in Settings, and staff see it on the person page", async ({
  page,
  testing,
}) => {
  await testing.login({ username: "test_profile_kid", name: "Riley Profile", role: "student" });
  await testing.login({ username: "test_profile_teacher", role: "teacher" });
  await loginViaUi(page, "test_profile_kid", "testpassword123");
  await page.getByTestId("nav-settings").first().click();

  await page.getByTestId("profile-instrument-drums").click();
  await page.getByTestId("profile-experience-drums").click();
  await page.getByRole("option", { name: "1–3 years" }).click();
  await page.getByTestId("profile-instrument-other").click();
  // "Something else" needs a name before the profile can be saved.
  await expect(page.getByTestId("save-profile")).toBeDisabled();
  await page.getByTestId("profile-other-name").fill("Cajón");
  await page.getByTestId("profile-background").fill("Played in a garage band.");
  await page.getByTestId("save-profile").click();
  await expect(page.getByTestId("profile-saved")).toBeVisible();

  await page.reload();
  await expect(page.getByTestId("profile-background")).toHaveValue("Played in a garage band.");
  await expect(page.getByTestId("profile-other-name")).toHaveValue("Cajón");

  // An instrument taken off the list is removed, not kept beside the others.
  await page.getByTestId("profile-instrument-other").click();
  await page.getByTestId("save-profile").click();
  await expect(page.getByTestId("profile-saved")).toBeVisible();

  await loginViaUi(page, "test_profile_teacher", "testpassword123");
  await page.getByTestId("nav-people").click();
  await page.getByRole("link", { name: "Riley Profile" }).click();
  const profile = page.getByTestId("person-profile");
  await expect(profile).toContainText("Drums");
  await expect(profile).toContainText("1–3 years");
  await expect(profile).toContainText("Played in a garage band.");
  await expect(profile).not.toContainText("Cajón");
});
