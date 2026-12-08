import { expect, test } from "./helpers.js";

/** The Monday at least a week ahead, so every slot on it is in the future. */
function mondayNextWeek(): string {
  const date = new Date();
  date.setDate(date.getDate() + 7 + ((8 - date.getDay()) % 7));
  return date.toISOString().slice(0, 10);
}

test.describe("Book a lesson", () => {
  test("a student books a free slot, and its calendar event takes the slot", async ({
    page,
    testing,
  }) => {
    await testing.login({
      username: "test_booker",
      role: "student",
      name: "Bea Booker",
    });
    await testing.seedRate({
      username: "test_booker",
      location_type: "online",
      rate_cents: 6000,
      billing_model: "monthly_prepaid",
    });
    await testing.connectCalendar();

    const bookingPage = `/book-lesson?date=${mondayNextWeek()}`;
    await page.goto(bookingPage);
    const firstSlot = page.getByTestId("slot").first();
    await expect(firstSlot).toBeVisible();
    const bookedTime = await firstSlot.textContent();

    await firstSlot.click();
    await page.getByRole("button", { name: "Book Lesson" }).click();
    await expect(page.getByTestId("my-lessons")).toBeVisible();
    await expect(page.getByTestId("my-lesson-card")).toHaveCount(1);

    // The worker writes the lesson's event to the calendar, which then blocks the slot.
    await expect
      .poll(
        async () => {
          await page.goto(bookingPage);
          await expect(page.getByTestId("slot").first()).toBeVisible();
          return page.getByTestId("slot").first().textContent();
        },
        { timeout: 15_000 },
      )
      .not.toBe(bookedTime);
  });

  test("a pay-per-lesson booking holds the slot until Stripe confirms the deposit", async ({
    page,
    testing,
  }) => {
    await testing.login({ username: "test_payer", role: "student", name: "Pat Payer" });
    await testing.seedRate({
      username: "test_payer",
      location_type: "online",
      rate_cents: 6000,
      billing_model: "single_booking",
    });
    await testing.connectCalendar();

    const bookingPage = `/book-lesson?date=${mondayNextWeek()}`;
    await page.goto(bookingPage);
    const firstSlot = page.getByTestId("slot").first();
    await expect(firstSlot).toBeVisible();
    const heldTime = await firstSlot.textContent();

    // The Stripe fake sends the browser straight to the success URL, as a paid Checkout would.
    await firstSlot.click();
    await page.getByRole("button", { name: "Book Lesson" }).click();
    await expect(page.getByTestId("deposit-received")).toBeVisible();
    await expect(page.getByTestId("my-lesson-card")).toHaveCount(0);

    // The hold takes the slot before any lesson or calendar event exists.
    await page.goto(bookingPage);
    await expect(page.getByTestId("slot").first()).toBeVisible();
    await expect(page.getByTestId("slot").first()).not.toHaveText(heldTime ?? "");

    await testing.payBookingDeposit("test_payer");
    await page.goto("/my-lessons");
    await expect(page.getByTestId("my-lesson-card")).toHaveCount(1);
  });
});
