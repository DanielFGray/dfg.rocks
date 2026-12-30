import { test, expect, loginViaUi } from "./helpers.js";

/**
 * The admin's free-members list on the People page, under the "Free members" role filter: what
 * each row shows, and the actions that admit an account. A submission's address is free text, so
 * the match it shows is read-only context.
 */

const adminUi = async (page: import("@playwright/test").Page) => {
  await loginViaUi(page, "test_admin", "testpassword123");
  await page.getByTestId("nav-people").click();
  await expect(page.getByTestId("people")).toBeVisible();
  await page.getByTestId("people-role-filter").click();
  await page.getByTestId("select-option-free").click();
};

test.describe("free members list", () => {
  test("a free member shows sign-up, provider, last session and its matched submissions", async ({
    page,
    testing,
  }) => {
    await testing.login();
    await testing.login({
      username: "test_freemember",
      role: null,
      name: "Fay Free",
      email: "fay.free@example.com",
    });
    // The submission's address is typed by a visitor: it matches in another case.
    await testing.seedSubmission({ name: "Fay Inquirer", email: "FAY.FREE@example.com" });
    await testing.seedSubmission({ name: "Stray Inquirer", email: "stray@example.com" });

    await adminUi(page);

    const member = page.getByTestId("free-member").filter({ hasText: "Fay Free" });
    await expect(member).toBeVisible();
    await expect(member.getByTestId("free-member-provider")).toContainText("Password");
    await expect(member.getByText(/Signed up /)).toBeVisible();
    await expect(member.getByText(/Last session /)).toBeVisible();

    const submission = member.getByTestId("free-member-submission");
    await expect(submission).toContainText("Fay Inquirer");
    await expect(submission).toContainText("FAY.FREE@example.com");
    // Another visitor's submission never matches.
    await expect(
      page.getByTestId("free-member-submission").filter({ hasText: "Stray Inquirer" }),
    ).toHaveCount(0);
  });

  test("a spam submission stays matched and carries the spam mark", async ({ page, testing }) => {
    await testing.login();
    await testing.login({
      username: "test_spam_member",
      role: null,
      name: "Sam Spam",
      email: "sam.spam@example.com",
    });
    await testing.seedSubmission({
      name: "Marked Inquirer",
      email: "sam.spam@example.com",
      spam_reason: "proxy",
    });

    await adminUi(page);
    const submission = page
      .getByTestId("free-member")
      .filter({ hasText: "Sam Spam" })
      .getByTestId("free-member-submission");
    await expect(submission).toBeVisible();
    await expect(submission.getByTestId("free-member-spam-reason")).toContainText("Spam: proxy");
  });

  test("a teacher reads the plain list and no member's matched submissions", async ({
    page,
    testing,
  }) => {
    await testing.login();
    await testing.login({
      username: "test_teacher_view",
      role: "teacher",
      name: "Tera Teacher",
      email: "tera.teacher@example.com",
    });
    await testing.login({
      username: "test_teacher_member",
      role: null,
      name: "Toby Free",
      email: "toby.free@example.com",
    });
    await testing.seedSubmission({ name: "Toby Inquirer", email: "toby.free@example.com" });

    await loginViaUi(page, "test_teacher_view", "testpassword123");
    await page.getByTestId("nav-people").click();
    await expect(page.getByTestId("people")).toBeVisible();
    await page.getByTestId("people-role-filter").click();
    await page.getByTestId("select-option-free").click();

    // The plain people list shows the member; the free-members view and its
    // submission content stay behind "administer".
    await expect(page.getByTestId("people").getByText("Toby Free").first()).toBeVisible();
    await expect(page.getByTestId("free-member")).toHaveCount(0);
    await expect(page.getByTestId("free-member-submission")).toHaveCount(0);
  });

  test("at a phone's width the actions stay inside the card", async ({ page, testing }) => {
    await testing.login();
    await testing.login({
      username: "test_narrow_member",
      role: null,
      name: "Nora Narrow",
      email: "nora.narrow@example.com",
    });

    await loginViaUi(page, "test_admin", "testpassword123");
    await page.setViewportSize({ width: 390, height: 844 });
    // At a phone's width the nav hides behind the menu toggle.
    await page.getByTestId("nav-menu-toggle").click();
    const sidebar = page.getByRole("dialog", { name: "Menu" });
    await expect(sidebar).toBeVisible();
    await sidebar.getByTestId("nav-people").click();
    await page.getByTestId("people-role-filter").click();
    await page.getByTestId("select-option-free").click();
    const card = page.getByTestId("free-member").filter({ hasText: "Nora Narrow" });
    await expect(card).toBeVisible();

    for (const name of [
      "Admit as student",
      "Admit as parent",
      "Set rate",
      "Enroll",
      "Add to family",
    ]) {
      const box = await card.getByRole("button", { name }).boundingBox();
      const cardBox = await card.boundingBox();
      expect(box, name).not.toBeNull();
      expect(cardBox, name).not.toBeNull();
      expect(box!.x, name).toBeGreaterThanOrEqual(cardBox!.x);
      expect(box!.x + box!.width, name).toBeLessThanOrEqual(cardBox!.x + cardBox!.width);
    }
  });

  test("admitting as a student from the list gives the role", async ({ page, testing }) => {
    await testing.login();
    await testing.login({
      username: "test_admit_member",
      role: null,
      name: "Ada Admit",
      email: "ada.admit@example.com",
    });

    await adminUi(page);
    const member = page.getByTestId("free-member").filter({ hasText: "Ada Admit" });
    await member.getByTestId("admit-student").click();

    const dialog = page.getByRole("alertdialog", { name: "Admit as student?" });
    await dialog.getByRole("button", { name: "Admit" }).click();

    // The admitted account leaves the free list.
    await expect(member).toHaveCount(0);

    // The role filter the account holds is now the role it was admitted to.
    await page.getByTestId("people-role-filter").click();
    await page.getByTestId("select-option-student").click();
    await expect(
      page
        .getByTestId("people")
        .getByText("Ada Admit")
        .locator("xpath=ancestor::div[contains(@class,'rounded-xl')]")
        .first(),
    ).toBeVisible();
  });

  test("admitting as a parent from the list gives the role", async ({ page, testing }) => {
    await testing.login();
    await testing.login({
      username: "test_admit_parent",
      role: null,
      name: "Pia Parent",
      email: "pia.parent@example.com",
    });

    await adminUi(page);
    const member = page.getByTestId("free-member").filter({ hasText: "Pia Parent" });
    await member.getByTestId("admit-parent").click();

    const dialog = page.getByRole("alertdialog", { name: "Admit as parent?" });
    await dialog.getByRole("button", { name: "Admit" }).click();

    await expect(member).toHaveCount(0);

    await page.getByTestId("people-role-filter").click();
    await page.getByTestId("select-option-parent").click();
    await expect(
      page
        .getByTestId("people")
        .getByText("Pia Parent")
        .locator("xpath=ancestor::div[contains(@class,'rounded-xl')]")
        .first(),
    ).toBeVisible();
  });

  test("setting a rate and enrolling from the list admit the member", async ({ page, testing }) => {
    await testing.login();
    await testing.login({
      username: "test_rate_member",
      role: null,
      name: "Rory Rate",
      email: "rory.rate@example.com",
    });
    await testing.login({
      username: "test_enroll_member",
      role: null,
      name: "Ellie Enroll",
      email: "ellie.enroll@example.com",
    });
    await testing.seedCourse({ title: "Test: Enrollment Course", instrument: "Drums" });

    await adminUi(page);

    const rateMember = page.getByTestId("free-member").filter({ hasText: "Rory Rate" });
    await rateMember.getByRole("button", { name: "Set rate" }).click();
    const rateForm = page.getByTestId("student-rate-form");
    await rateForm.getByLabel("Rate amount (USD)").fill("180");
    await rateForm.getByRole("button", { name: "Save rate" }).click();
    await expect(rateMember).toHaveCount(0);

    const enrollMember = page.getByTestId("free-member").filter({ hasText: "Ellie Enroll" });
    await enrollMember.getByRole("button", { name: "Enroll" }).click();
    const enrollForm = page.getByTestId("enroll-form");
    await enrollForm.getByRole("button", { name: /Course/ }).click();
    const courseOption = page.getByRole("option", { name: /Test: Enrollment Course/ });
    await expect(courseOption).toBeVisible();
    await courseOption.click();
    await enrollForm.getByRole("button", { name: "Enroll", exact: true }).click();
    await expect(enrollMember).toHaveCount(0);
  });

  test("add to family puts the account into the family and admits nothing", async ({
    page,
    testing,
  }) => {
    await testing.login();
    await testing.login({
      username: "test_family_member",
      role: null,
      name: "Fina Family",
      email: "fina.family@example.com",
    });
    await testing.seedFamily({ name: "Free Member Family", slug: "free-member-family" });

    await adminUi(page);
    const member = page.getByTestId("free-member").filter({ hasText: "Fina Family" });
    await member.getByRole("button", { name: "Add to family" }).click();

    const dialog = page.getByRole("alertdialog", { name: "Add to family" });
    await dialog.getByTestId("add-family-select").click();
    await page.getByRole("option", { name: "Free Member Family" }).click();
    await dialog.getByRole("button", { name: "Add" }).click();

    // The account stays a free member: adding to a family admits nothing.
    await expect(member).toBeVisible();

    await page.getByTestId("people-role-filter").click();
    await page.getByTestId("select-option-all").click();
    await page.getByRole("link", { name: "Fina Family" }).click();
    await expect(page.getByTestId("person-families")).toContainText("Free Member Family");
  });
});

// Each test here refuses the page data's server function, and the second also repeats a family add
// that the API refuses. The browser logs each refusal as a failed resource at its own URL. The
// query retries three times (after 1, 2 and 4 s) before it fails, so the alert has a longer limit.
test.describe("free members page data failure", () => {
  test.use({ expectRefusedApi: ["/_serverFn/", "/family"] });

  const refusePageData = (page: import("@playwright/test").Page) =>
    page.route("**/_serverFn/**", (route) =>
      route.fulfill({ status: 403, contentType: "text/plain", body: "Page data refused" }),
    );

  test("a failed first load states the failure", async ({ page, testing }) => {
    await testing.login();
    await loginViaUi(page, "test_admin", "testpassword123");
    await page.getByTestId("nav-people").click();
    await expect(page.getByTestId("people")).toBeVisible();

    await refusePageData(page);
    await page.getByTestId("people-role-filter").click();
    await page.getByTestId("select-option-free").click();

    await expect(page.getByTestId("free-members-error")).toHaveText("Page data refused", {
      timeout: 20_000,
    });
  });

  test("a refused family add says why, and a failed refetch keeps the rows and the open form", async ({
    page,
    testing,
  }) => {
    await testing.login();
    await testing.login({
      username: "test_fail_member",
      role: null,
      name: "Felix Fail",
      email: "felix.fail@example.com",
    });
    await testing.seedFamily({ name: "Fail Family", slug: "fail-family" });
    await testing.seedFamilyMembership({
      username: "test_fail_member",
      family_slug: "fail-family",
    });

    await adminUi(page);
    const member = page.getByTestId("free-member").filter({ hasText: "Felix Fail" });
    await member.getByRole("button", { name: "Add to family" }).click();
    const dialog = page.getByRole("alertdialog", { name: "Add to family" });
    await dialog.getByTestId("add-family-select").click();
    await page.getByRole("option", { name: "Fail Family" }).click();

    // The add settles, refused or not, by refetching the list. That refetch is the one that fails.
    await refusePageData(page);
    await dialog.getByRole("button", { name: "Add" }).click();
    await expect(dialog.getByRole("alert")).toHaveText("That account is already a member");

    await expect(page.getByTestId("free-members-error")).toHaveText("Page data refused", {
      timeout: 20_000,
    });
    await expect(member).toBeVisible();
    await expect(dialog.getByTestId("add-family-select")).toContainText("Fail Family");
  });
});

test.describe("submissions account match", () => {
  test("a submission whose address matches a verified account links to it", async ({
    page,
    testing,
  }) => {
    await testing.login();
    await testing.login({
      username: "test_match_member",
      role: null,
      name: "Mia Match",
      email: "mia.match@example.com",
    });
    await testing.seedSubmission({ name: "Matched Inquirer", email: "MIA.MATCH@example.com" });

    await loginViaUi(page, "test_admin", "testpassword123");
    await page.getByTestId("nav-submissions").click();
    const row = page.getByTestId("submission").filter({ hasText: "Matched Inquirer" });
    await row.getByTestId("submission-account").click();
    await expect(page.getByTestId("person-detail")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Mia Match" })).toBeVisible();
  });
});
