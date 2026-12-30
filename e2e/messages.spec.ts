import type { Route } from "@playwright/test";
import { test, expect } from "./helpers.js";

test.describe("messages", () => {
  test("conversation list selects one conversation and moves with arrow keys", async ({
    page,
    testing,
  }) => {
    // The admin must exist before the messages are seeded; each login replaces the
    // session cookie, so the admin's login runs again last to browse as the admin.
    await testing.login({ username: "test_admin", role: "admin" });
    await testing.login({ username: "test_student_one", role: "student", name: "Student One" });
    await testing.login({ username: "test_student_two", role: "student", name: "Student Two" });
    await testing.seedMessage({
      sender_username: "test_student_one",
      recipient_username: "test_admin",
      body: "Hello from Student One",
    });
    await testing.seedMessage({
      sender_username: "test_student_two",
      recipient_username: "test_admin",
      body: "Hello from Student Two",
    });
    await testing.login({ username: "test_admin", role: "admin" });

    await page.goto("/messages");
    await expect(page.getByTestId("messages")).toBeVisible();

    const list = page.getByRole("grid", { name: "Conversations" });
    const studentOne = list.getByRole("row", { name: /Student One/ });
    const studentTwo = list.getByRole("row", { name: /Student Two/ });

    // Messages load newest-first, so Student Two (seeded last) is the first conversation
    // and auto-selected on load.
    await expect(studentOne).toHaveAttribute("aria-selected", "false");
    await expect(studentTwo).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("heading", { name: "Student Two" })).toBeVisible();
    // Opening Student Two's conversation read it, so only Student One's message is unread.
    const unread = page.getByTestId("portal-nav").getByTestId("nav-messages-unread");
    await expect(unread).toHaveText("1");
    // Down moves selection to the next conversation and swaps the thread.
    await studentTwo.press("ArrowDown");
    await expect(studentOne).toHaveAttribute("aria-selected", "true");
    await expect(studentTwo).toHaveAttribute("aria-selected", "false");
    await expect(page.getByRole("heading", { name: "Student One" })).toBeVisible();
    await expect(unread).toHaveCount(0);

    // Up moves back.
    await studentOne.press("ArrowUp");
    await expect(studentTwo).toHaveAttribute("aria-selected", "true");
    await expect(studentOne).toHaveAttribute("aria-selected", "false");
    await expect(page.getByRole("heading", { name: "Student Two" })).toBeVisible();

    // A click selects the conversation.
    await studentOne.click();
    await expect(studentOne).toHaveAttribute("aria-selected", "true");
    await expect(studentTwo).toHaveAttribute("aria-selected", "false");
    await expect(page.getByRole("heading", { name: "Student One" })).toBeVisible();
  });

  test("the nav counts a message sent before the event stream opened", async ({
    page,
    context,
    testing,
  }) => {
    await testing.login({ username: "test_admin", role: "admin" });
    await testing.login({ username: "test_student_one", role: "student", name: "Student One" });
    const message = { sender_username: "test_student_one", recipient_username: "test_admin" };
    await testing.seedMessage({ ...message, body: "First" });
    await testing.login({ username: "test_admin", role: "admin" });

    const stream = Promise.withResolvers<Route>();
    await page.route("**/api/events", (route) => stream.resolve(route));
    await page.goto("/dashboard");
    const unread = page.getByTestId("portal-nav").getByTestId("nav-messages-unread");
    await expect(unread).toHaveText("1");
    // A second tab, whose stream is not held, shows when the next message has been published.
    const witness = await context.newPage();
    await witness.goto("/dashboard");
    const witnessUnread = witness.getByTestId("portal-nav").getByTestId("nav-messages-unread");
    await expect(witnessUnread).toHaveText("1");

    await testing.seedMessage({ ...message, body: "Second" });
    await expect(witnessUnread).toHaveText("2");
    await (await stream.promise).continue();
    await expect(unread).toHaveText("2");
  });

  test.describe("when the event stream is refused", () => {
    // The browser logs each refusal. The fixture allows only a 4xx: an EventSource treats it as it
    // does a proxy's 502 or 503, and does not retry.
    test.use({ expectRefusedApi: ["/api/events"] });

    test("the nav keeps counting after the event stream is answered with an error", async ({
      page,
      testing,
    }) => {
      await testing.login({ username: "test_admin", role: "admin" });
      await testing.login({ username: "test_student_one", role: "student", name: "Student One" });
      const message = { sender_username: "test_student_one", recipient_username: "test_admin" };
      await testing.seedMessage({ ...message, body: "First" });
      await testing.login({ username: "test_admin", role: "admin" });

      let refused = 0;
      await page.route("**/api/events", (route) =>
        refused++ < 2 ? route.fulfill({ status: 404 }) : route.continue(),
      );
      await page.goto("/dashboard");
      const unread = page.getByTestId("portal-nav").getByTestId("nav-messages-unread");
      await expect(unread).toHaveText("1");

      await testing.seedMessage({ ...message, body: "Second" });
      await expect(unread).toHaveText("2");
    });
  });
});
