import type { Page } from "@playwright/test";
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
      await expect(page.getByRole("alertdialog")).toContainText(`${minutes}-minute`);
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

/** The first-login steps a newly admitted account meets before the rest of the portal. */
async function finishOnboarding(page: Page) {
  await expect(page.getByTestId("onboarding")).toBeVisible();
  const next = page.getByTestId("onboarding-next");
  while ((await next.textContent()) !== "Finish") await next.click();
  await next.click();
  await expect(page).toHaveURL(/\/dashboard$/);
}

test.describe("Book a lesson without an account", () => {
  const onlineRate = [
    { location_type: "online", rate_cents: 4500, lesson_duration_minutes: 60 as const },
  ];

  test("a visitor signs in with Google, books for themselves, pays and is a student", async ({
    page,
    testing,
  }) => {
    await testing.connectCalendar();
    await testing.seedStudioRates(onlineRate);
    await testing.signInAsGoogle({ email: "test_visitor@example.com", name: "test_visitor" });

    await page.goto(`/book-lesson?date=${mondayNextWeek()}`);
    await expect(page.getByTestId("booking-length")).toContainText("$45");
    const slot = page.getByTestId("slot").first();
    const chosen = (await slot.textContent()) ?? "";
    await slot.click();
    await page.getByRole("button", { name: "Continue with Google" }).click();

    // Back on the booking page with the chosen time, asked who the lesson is for.
    await expect(page.getByTestId("booking-choose-who")).toContainText(chosen);
    await page.getByTestId("booking-for-me").click();
    await expect(page.getByRole("alertdialog")).toContainText(chosen);
    await page.getByRole("button", { name: "Book Lesson" }).click();
    await expect(page.getByTestId("deposit-received")).toBeVisible();
    await testing.payBookingDeposit("test_visitor");

    // The confirmed payment made them a student. The open page learns it without a reload, and
    // the way into the program leads through onboarding, once.
    await expect(page.getByTestId("nav-my-lessons")).toBeVisible();
    await page.getByRole("link", { name: "All Lessons" }).click();
    await finishOnboarding(page);
    await page.getByTestId("nav-my-lessons").click();
    await expect(page.getByTestId("my-lesson-card")).toHaveCount(1);

    // The studio's price is now the student's own, so a later change of the default leaves it.
    await testing.seedStudioRates([{ ...onlineRate[0], rate_cents: 9900 }]);
    await page.goto(`/book-lesson?date=${mondayNextWeek()}`);
    await expect(page.getByTestId("booking-length")).toContainText("$45");
    await expect(page.getByTestId("booking-who")).toHaveCount(0);
  });

  test("a visitor adds a child and books and pays for the child's first lesson", async ({
    page,
    testing,
  }) => {
    await testing.connectCalendar();
    await testing.seedStudioRates(onlineRate);
    await testing.signInAsGoogle({ email: "test_parent@example.com", name: "test_parent" });

    await page.goto(`/book-lesson?date=${mondayNextWeek()}`);
    await page.getByTestId("slot").first().click();
    await page.getByRole("button", { name: "Continue with Google" }).click();

    await page.getByTestId("booking-for-child").click();
    await page.getByTestId("child-name-input").fill("test_child");
    await page.getByTestId("add-student-submit").click();
    await expect(page.getByRole("alertdialog")).toContainText("for test_child");
    await page.getByRole("button", { name: "Book Lesson" }).click();
    // Adding the child made them a parent, who sees onboarding on the way back from Stripe.
    await finishOnboarding(page);
    await testing.payBookingDeposit("test_parent");

    await page.goto("/my-lessons");
    await expect(page.getByTestId("my-lesson-card")).toHaveCount(1);
    await page.goto(`/book-lesson?date=${mondayNextWeek()}`);
    await expect(page.getByTestId("booking-student")).toContainText("test_child");
    await expect(page.getByTestId("booking-length")).toContainText("$45");
  });
  test("a sign-in return whose prices lost the chosen place shows the place it books", async ({
    page,
    testing,
  }) => {
    await testing.connectCalendar();
    // The visitor sees one studio place, the home visit, and picks a time at it.
    await testing.seedStudioRates([
      {
        location_type: "in_person_teacher_travels",
        rate_cents: 7000,
        lesson_duration_minutes: 60 as const,
      },
    ]);
    // An existing student whose own prices cover only online, whom the Google sign-in returns as.
    await testing.login({
      username: "test_online_student",
      role: "student",
      email: "test_online_student@example.com",
    });
    await testing.seedRate({
      username: "test_online_student",
      location_type: "online",
      rate_cents: 4800,
      duration_minutes: 60,
      billing_model: "single_booking",
    });
    await page.context().clearCookies();
    await testing.signInAsGoogle({
      email: "test_online_student@example.com",
      name: "test_online_student",
    });

    await page.goto(`/book-lesson?date=${mondayNextWeek()}`);
    await expect(page.getByTestId("booking-location")).toContainText("In-Person");
    await page.getByTestId("slot").first().click();
    await expect(page.getByRole("button", { name: "Continue with Google" })).toBeVisible();
    // Staff withdraw the home-visit default while they sign in.
    await testing.seedStudioRates([
      { location_type: "online", rate_cents: 4500, lesson_duration_minutes: 60 as const },
    ]);
    await page.getByRole("button", { name: "Continue with Google" }).click();

    // Back signed in, the home visit is gone from their prices: the page drops it, and the chosen
    // time with it, instead of booking the first place on the list silently.
    await expect(page.getByTestId("booking-location")).toContainText("Online");
    await expect(page.getByRole("alertdialog")).toHaveCount(0);

    // They book again, and the dialog names the place and the price it books.
    await page.getByTestId("slot").first().click();
    await expect(page.getByRole("alertdialog")).toContainText("Online");
    await expect(page.getByRole("alertdialog")).toContainText("$48");
    await page.getByRole("button", { name: "Book Lesson" }).click();
    await expect(page.getByTestId("deposit-received")).toBeVisible();
    await testing.payBookingDeposit("test_online_student");
    await page.goto("/my-lessons");
    await expect(page.getByTestId("my-lesson-card")).toHaveCount(1);
  });
});

test("an admin sets the studio price that a visitor is shown", async ({ page, testing }) => {
  await testing.connectCalendar();
  await testing.login({ username: "test_admin", role: "admin" });
  await page.goto("/settings");
  await page.getByTestId("studio-rate-online").fill("52");
  await page.getByTestId("save-studio-rates").click();
  // The button is disabled while the save runs too, so wait for its label to return first.
  await expect(page.getByTestId("save-studio-rates")).toHaveText("Save studio rates");
  await expect(page.getByTestId("save-studio-rates")).toBeDisabled();

  // Leave the settings page first, so nothing on it asks for admin data once signed out.
  await page.goto("about:blank");
  await page.context().clearCookies();
  await page.goto(`/book-lesson?date=${mondayNextWeek()}`);
  await expect(page.getByTestId("booking-length")).toContainText("$52");
});

test("the open times anyone may ask for are bounded", async ({ page }) => {
  for (const query of [
    "date=2030-01-07&duration=0",
    "date=2030-01-07&days=100000",
    "date=soon",
    // A date-shaped string that names no day must not reach the calendar read, which would
    // throw, and a fractional day count must not offer times past what was checked.
    "date=2030-99-99",
    "date=2030-02-30",
    "date=2030-01-07&days=1.5",
    "date=2030-01-07&duration=45.5",
  ]) {
    const response = await page.request.get(`/api/available-slots?${query}`);
    expect(response.status(), query).toBe(400);
  }
});

test("an impossible date in the booking address shows a real week", async ({ page, testing }) => {
  await testing.connectCalendar();
  await testing.seedStudioRates([
    { location_type: "online", rate_cents: 4500, lesson_duration_minutes: 60 as const },
  ]);
  await page.goto("/book-lesson?date=2030-02-30");
  await expect(page.getByTestId("booking-location")).toBeVisible();
  // The page falls back to a real day; it must not show "Week of Invalid Date".
  await expect(page.getByText(/Week of/)).not.toContainText("Invalid");
});
