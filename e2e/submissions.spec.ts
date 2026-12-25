import { test, expect, loginViaUi } from "./helpers.js";

test.describe("submissions", () => {
  test("submissions page renders", async ({ page, testing }) => {
    await testing.login();
    await loginViaUi(page, "test_admin", "testpassword123");
    await page.getByTestId("nav-submissions").click();
    await expect(page.getByTestId("submissions")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Contact Submissions" })).toBeVisible();
  });
});

test.describe("submissions spam filter", () => {
  test("the inbox leaves spam out and the filter shows it", async ({ page, testing }) => {
    await testing.login();
    await testing.seedSubmission({ name: "Real Inquiry", email: "test-real@example.com" });
    await testing.seedSubmission({
      name: "Bot Spammer",
      email: "test-bot@example.com",
      spam_reason: "proxy",
    });
    await loginViaUi(page, "test_admin", "testpassword123");
    await page.getByTestId("nav-submissions").click();

    const submissions = page.getByTestId("submissions");
    await expect(submissions.getByText("Real Inquiry")).toBeVisible();
    await expect(submissions.getByText("Bot Spammer")).toHaveCount(0);

    await page.getByTestId("spam-filter").click();
    await expect(submissions.getByText("Bot Spammer")).toBeVisible();
    await expect(submissions.getByText("Real Inquiry")).toHaveCount(0);
  });

  test("a submission can be marked as spam and put back", async ({ page, testing }) => {
    await testing.login();
    await testing.seedSubmission({ name: "Marked Inquiry", email: "test-marked@example.com" });
    await loginViaUi(page, "test_admin", "testpassword123");
    await page.getByTestId("nav-submissions").click();

    const submissions = page.getByTestId("submissions");
    const row = submissions
      .getByText("Marked Inquiry")
      .locator("xpath=ancestor::div[contains(@class,'rounded-xl')]")
      .first();
    await expect(row).toBeVisible();

    // Marking it as spam takes it out of the inbox and into the spam list.
    await row.getByTestId("toggle-spam").click();
    await expect(submissions.getByText("Marked Inquiry")).toHaveCount(0);

    await page.getByTestId("spam-filter").click();
    const spamRow = submissions
      .getByText("Marked Inquiry")
      .locator("xpath=ancestor::div[contains(@class,'rounded-xl')]")
      .first();
    await expect(spamRow).toBeVisible();
    await expect(spamRow.getByTestId("spam-reason")).toBeVisible();

    // Putting it back returns it to the inbox.
    await spamRow.getByTestId("toggle-spam").click();
    await page.getByTestId("spam-filter").click();
    await expect(submissions.getByText("Marked Inquiry")).toBeVisible();
  });
});

test.describe("submission actions", () => {
  test("a row offers a reply by each method the visitor ticked", async ({ page, testing }) => {
    await testing.login();
    await testing.seedSubmission({
      name: "Texting Parent",
      email: "test-texting@example.com",
      phone: "409-555-0100",
      contact_methods: ["text"],
    });
    await loginViaUi(page, "test_admin", "testpassword123");
    await page.getByTestId("nav-submissions").click();

    const row = page.getByTestId("submission").filter({ hasText: "Texting Parent" });
    await expect(row.getByRole("link", { name: "Text", exact: true })).toHaveAttribute(
      "href",
      /^sms:\+14095550100\?&body=/,
    );
    await expect(row.getByRole("link", { name: "Call", exact: true })).toHaveCount(0);
    await expect(row.getByRole("link", { name: "Reply by email" })).toHaveCount(0);
  });

  // Gmail drops sms: links, so the email's Text button opens the row with its Text link ready.
  test("an email's text link opens the row with its Text link focused", async ({
    page,
    testing,
  }) => {
    await testing.login();
    const id = await testing.seedSubmission({
      name: "Linked Texter",
      email: "test-linked-texter@example.com",
      phone: "409-555-0100",
      contact_methods: ["text"],
    });
    await loginViaUi(page, "test_admin", "testpassword123");
    await page.goto(`/submissions?id=${id}&action=text`);

    const row = page.getByTestId("submission").filter({ hasText: "Linked Texter" });
    await expect(row.getByRole("link", { name: "Text", exact: true })).toBeFocused();
  });

  // The admin's notification email links here; the invite starts from the submission.
  test("an email's invite link opens the invite form filled in, and sending it marks the row read", async ({
    page,
    testing,
  }) => {
    await testing.login();
    const id = await testing.seedSubmission({
      name: "Invited Inquirer",
      email: "test-invited-inquirer@example.com",
      contact_methods: ["email"],
    });
    await loginViaUi(page, "test_admin", "testpassword123");
    await page.goto(`/submissions?id=${id}&action=invite`);

    const form = page.getByTestId("invite-form");
    await expect(form.getByLabel("Name")).toHaveValue("Invited Inquirer");
    await expect(form.getByLabel("Email")).toHaveValue("test-invited-inquirer@example.com");
    await form.getByRole("button", { name: "Send Invite" }).click();

    await expect(form).toHaveCount(0);
    const row = page.getByTestId("submission").filter({ hasText: "Invited Inquirer" });
    await expect(row.getByRole("button", { name: "Mark unread" })).toBeVisible();
  });

  test("inviting from a submission updates an already-visited People page", async ({
    page,
    testing,
  }) => {
    await testing.login();
    await testing.seedSubmission({
      name: "Warm Cache Inquirer",
      email: "test-warm-cache@example.com",
      contact_methods: ["email"],
    });
    await loginViaUi(page, "test_admin", "testpassword123");

    // Warm the People cache before navigating to Submissions.
    await page.getByTestId("nav-people").click();
    await expect(page.getByTestId("people")).toBeVisible();

    await page.getByTestId("nav-submissions").click();
    const row = page.getByTestId("submission").filter({ hasText: "Warm Cache Inquirer" });
    await row.getByRole("button", { name: "Invite" }).click();
    const form = page.getByTestId("invite-form");
    await expect(form.getByLabel("Name")).toHaveValue("Warm Cache Inquirer");
    await form.getByRole("button", { name: "Send Invite" }).click();
    await expect(form).toHaveCount(0);

    await page.getByTestId("nav-people").click();
    await expect(page.getByTestId("people").getByText("Warm Cache Inquirer").first()).toBeVisible();
  });
});
