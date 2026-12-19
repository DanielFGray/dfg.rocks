import { test, expect } from "./helpers.js";

test.describe("paying a bill online", () => {
  test("a payer pays half of a bill, then the rest, and each payment lands once Stripe confirms it", async ({
    page,
    testing,
  }) => {
    await testing.clear();
    await testing.login({ username: "test_pay_bill", role: "student", onboarded: true });
    await testing.seedBill({ username: "test_pay_bill", total_cents: 6000 });
    await testing.login({ username: "test_pay_bill", role: "student", onboarded: true });

    await page.goto("/bills");
    await page
      .getByRole("link", { name: /^#\d+$/ })
      .first()
      .click();
    await expect(page.getByTestId("pay-bill")).toContainText("$60.00 is due");

    // Under half the balance cannot be paid.
    await page.getByTestId("pay-amount-input").fill("29.99");
    await expect(page.getByTestId("pay-bill-button")).toBeDisabled();

    await page.getByTestId("pay-amount-input").fill("30.00");
    await page.getByTestId("pay-bill-button").click();
    // The Stripe fake answers with the success page, as if the payer had paid at once.
    await expect(page).toHaveURL(/paid=/);
    await expect(page.getByTestId("payment-returned")).toBeVisible();
    await testing.payBill("test_pay_bill", 3000);

    // Back on the bill itself, as the payer's next visit would be.
    await page.goto(new URL(page.url()).pathname);
    await expect(page.getByTestId("pay-bill")).toContainText("$30.00 is due");

    await page.getByTestId("pay-bill-button").click();
    await expect(page).toHaveURL(/paid=/);
    await expect(page.getByTestId("payment-returned")).toBeVisible();
    await testing.payBill("test_pay_bill", 3000);

    await page.reload();
    await expect(page.getByTestId("pay-bill")).toHaveCount(0);
    await expect(page.getByText("Paid", { exact: true }).first()).toBeVisible();
  });

  test("a payer sees the studio's handles and the bill number to put in the note", async ({
    page,
    testing,
  }) => {
    await testing.clear();
    await testing.login({ username: "test_pay_handles_admin", role: "admin", onboarded: true });
    await testing.login({ username: "test_pay_handles", role: "student", onboarded: true });
    await testing.seedBill({ username: "test_pay_handles", total_cents: 4000 });

    await testing.login({ username: "test_pay_handles_admin", role: "admin", onboarded: true });
    await page.goto("/settings");
    await page.getByTestId("handle-venmo-input").fill("@studio-venmo");
    await page.getByTestId("handle-zelle-input").fill("pay@example.com");
    await page.getByTestId("save-payment-handles").click();
    await expect(page.getByTestId("save-payment-handles")).toBeDisabled();

    await testing.login({ username: "test_pay_handles", role: "student", onboarded: true });
    await page.goto("/bills");
    await page
      .getByRole("link", { name: /^#\d+$/ })
      .first()
      .click();
    const list = page.getByTestId("payment-handles-list");
    await expect(list).toContainText("Venmo: @studio-venmo");
    await expect(list).toContainText("Zelle: pay@example.com");
    await expect(list).not.toContainText("PayPal");
    await expect(list).toContainText(/bill number \d+ in the note/);
  });
});
