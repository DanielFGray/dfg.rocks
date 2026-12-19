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

  test("a payer whose account credit covers the deposit books with no payment page", async ({
    page,
    testing,
  }) => {
    await testing.login({ username: "test_credited", role: "student", name: "Cora Credited" });
    await testing.seedRate({
      username: "test_credited",
      location_type: "online",
      rate_cents: 6000,
      billing_model: "single_booking",
    });
    await testing.seedCredit({ username: "test_credited", amount_cents: 2500 });
    await testing.connectCalendar();

    await page.goto(`/book-lesson?date=${mondayNextWeek()}`);
    await page.getByTestId("slot").first().click();
    await page.getByRole("button", { name: "Book Lesson" }).click();

    await expect(page.getByTestId("my-lessons")).toBeVisible();
    await expect(page.getByTestId("my-lesson-card")).toHaveCount(1);
    await page.goto("/bills");
    await expect(page.getByTestId("available-credit")).toContainText("$5.00");
  });

  test("a home visit asks for the address, shows its mileage, then books", async ({
    page,
    testing,
  }) => {
    await testing.login({ username: "test_home_visit", role: "student", name: "Hal Home" });
    await testing.seedRate({
      username: "test_home_visit",
      location_type: "in_person_teacher_travels",
      rate_cents: 6000,
      billing_model: "monthly_prepaid",
    });
    await testing.seedMileageSettings({
      home_base_address: "1 Example Plaza",
      free_radius_miles: 10,
      rate_per_mile_cents: 70,
    });
    await testing.connectCalendar();

    await page.goto(`/book-lesson?date=${mondayNextWeek()}`);
    await expect(page.getByTestId("booking-needs-address")).toBeVisible();
    await expect(page.getByTestId("slot")).toHaveCount(0);

    // The OpenRouteService fake reads the distance from the address: 40 miles round trip, 30
    // past the free radius, at 70 cents a mile.
    await page.getByTestId("home-address-input").fill("123 Example St, 20 miles away");
    await page.getByTestId("save-home-address").click();
    await expect(page.getByTestId("booking-mileage")).toContainText("$21.00");

    await page.getByTestId("slot").first().click();
    await page.getByRole("button", { name: "Book Lesson" }).click();
    await expect(page.getByTestId("my-lessons")).toBeVisible();
    await expect(page.getByTestId("my-lesson-card")).toHaveCount(1);
  });

  test("a payer who leaves Checkout sees the held slot and can release it", async ({
    page,
    testing,
  }) => {
    await testing.login({ username: "test_leaver", role: "student", name: "Lee Leaver" });
    await testing.seedRate({
      username: "test_leaver",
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
    await firstSlot.click();
    await page.getByRole("button", { name: "Book Lesson" }).click();
    await expect(page.getByTestId("deposit-received")).toBeVisible();

    // Back on the booking page, as Stripe's back link would bring them, the hold is offered.
    await page.goto(bookingPage);
    const held = page.getByTestId("held-slot");
    await expect(held).toHaveCount(1);
    await expect(held.getByRole("link", { name: "Finish paying" })).toBeVisible();
    await expect(page.getByTestId("slot").first()).not.toHaveText(heldTime ?? "");

    await held.getByRole("button", { name: "Release" }).click();
    await expect(held).toHaveCount(0);
    await expect(page.getByTestId("slot").first()).toHaveText(heldTime ?? "");
  });

  test("a student books 45 and 90 minutes, at places with a rate only", async ({
    page,
    testing,
  }) => {
    await testing.login({ username: "test_lengths", role: "student", name: "Len Lengths" });
    await testing.seedRate({
      username: "test_lengths",
      location_type: "online",
      rate_cents: 6000,
      billing_model: "monthly_prepaid",
    });
    await testing.connectCalendar();

    await page.goto(`/book-lesson?date=${mondayNextWeek()}`);
    await page.getByTestId("booking-location").click();
    await expect(page.getByRole("option")).toHaveText(["Online"]);
    await page.keyboard.press("Escape");

    for (const minutes of [45, 90]) {
      await page.getByTestId("booking-length").click();
      await page.getByRole("option", { name: new RegExp(`^${minutes} minutes`) }).click();
      await expect(page).toHaveURL(new RegExp(`minutes=${minutes}`));
      await page.getByTestId("slot").first().click();
      await expect(page.getByRole("alertdialog")).toContainText(`${minutes}-minute lesson`);
      await page.getByRole("button", { name: "Book Lesson" }).click();
      await expect(page.getByTestId("my-lessons")).toBeVisible();
      await expect(
        page.getByTestId("my-lesson-card").filter({ hasText: `${minutes} min` }),
      ).toHaveCount(1);
      await page.goto(`/book-lesson?date=${mondayNextWeek()}`);
    }
  });

  test("a student with no rate is told to contact their teacher", async ({ page, testing }) => {
    await testing.login({ username: "test_unpriced", role: "student", name: "Una Unpriced" });
    await testing.connectCalendar();

    await page.goto(`/book-lesson?date=${mondayNextWeek()}`);
    await expect(page.getByText("No lesson prices are set up for you yet")).toBeVisible();
    await expect(page.getByTestId("booking-location")).toHaveCount(0);
    await expect(page.getByTestId("slot")).toHaveCount(0);
  });
});
