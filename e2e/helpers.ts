import { test as base, expect, type ConsoleMessage, type Page } from "@playwright/test";
import type { AccountRole } from "../shared/schemas.js";

const vitePort = process.env.PLAYWRIGHT_VITE_PORT || process.env.VITE_PORT || "4174";
const api_url = process.env.API_URL || `http://127.0.0.1:${vitePort}`;

type TestingApi = {
  login(opts?: {
    username?: string;
    password?: string;
    /** Null is a free member; absent is an admin. */
    role?: AccountRole;
    /** False leaves the account at first login, so the portal shows onboarding. */
    onboarded?: boolean;
    name?: string;
    email?: string;
  }): Promise<void>;
  clear(): Promise<void>;
  seedSubmission(data: {
    name: string;
    email: string;
    phone?: string;
    contact_methods?: Array<"email" | "call" | "text">;
    spam_reason?: string;
  }): Promise<string>;
  seedCourse(data: {
    title: string;
    instrument: string;
    description?: string;
    modules?: Array<{
      title: string;
      description?: string;
      sort_order?: number;
    }>;
  }): Promise<string>;
  seedMaterial(data: {
    title: string;
    original_filename?: string;
    mime_type?: string;
    file_size?: number;
    visibility?: "public" | "global" | "course";
    source_file_path?: string;
  }): Promise<string>;
  assignMaterial(
    username: string,
    materialTitle: string,
    assignedTrackIndex?: number,
  ): Promise<void>;
  enroll(username: string, courseTitle: string): Promise<void>;
  seedFamily(data?: { name?: string; slug?: string; owner_username?: string }): Promise<void>;
  seedFamilyMembership(data: {
    username: string;
    family_slug: string;
    is_owner?: boolean;
    is_billing_contact?: boolean;
  }): Promise<void>;
  /** An issued bill the user owes. */
  seedBill(data: { username: string; total_cents: number }): Promise<void>;
  /** The admin mileage settings, saved as the settings page saves them. */
  seedMileageSettings(data: {
    home_base_address: string;
    free_radius_miles: number;
    rate_per_mile_cents: number;
  }): Promise<void>;
  /** Account credit for a payer who pays their own bills. */
  seedCredit(data: { username: string; amount_cents: number }): Promise<void>;
  seedSubscription(data: {
    username: string;
    plan: "monthly";
    status?: string;
    periodEndInDays?: number;
    cancelAtPeriodEnd?: boolean;
  }): Promise<void>;
  seedInvitation(data: {
    email: string;
    family_slug?: string;
    invited_role?: string;
    expires_at?: string;
  }): Promise<string>;
  seedDeleteAccountLink(data: { username: string }): Promise<string>;
  /** The magic link a login page would email this user: a /magic-login URL with a live token. */
  magicLink(username: string): Promise<string>;
  /** The login link in the account invitation emailed to this address. */
  invitationLink(email: string): Promise<string>;
  /** Moves the account invitation to this address past its expiry. */
  expireInvitation(email: string): Promise<void>;
  seedLesson(data: {
    username: string;
    scheduled_at?: string;
    duration_minutes?: number;
    location_type?: string;
    status?: string;
  }): Promise<void>;
  /** Connects the server's in-memory calendar with no events, so booking shows slots. */
  connectCalendar(): Promise<void>;
  /** The account the next "Sign in with Google" comes back as. */
  signInAsGoogle(data: { email: string; name: string }): Promise<void>;
  /** The studio's default price for each place, as admin settings saves them. */
  seedStudioRates(
    rates: Array<{
      location_type: string;
      rate_cents: number;
      lesson_duration_minutes: 30 | 60;
    }>,
  ): Promise<void>;
  /** Sends the webhook a paid Checkout event for this account's newest booking hold. */
  payBookingDeposit(username: string): Promise<void>;
  /** Sends the webhook a paid Checkout event for the Checkout Session of this account's newest bill. */
  payBill(username: string, amount_cents: number): Promise<void>;
  /** Delivers the paid Checkout Session event that records the buyer's lifetime pass. */
  payLifetimePass(username: string): Promise<void>;
  seedRate(data: {
    username: string;
    location_type: string;
    rate_cents: number;
    duration_minutes?: 30 | 60;
    billing_model?: "single_booking" | "monthly_prepaid";
  }): Promise<void>;
  seedMessage(data: {
    sender_username: string;
    recipient_username: string;
    body: string;
  }): Promise<void>;
  setTestimonialReminder(data: {
    username: string;
    prompt_enabled?: boolean;
    next_prompt_at?: string;
  }): Promise<void>;
};

/** Login through the UI (client-side routing) */
const loginViaUi = async (page: Page, username: string, password: string) => {
  // `testing.login()` seeds users by issuing a real session. UI-login tests
  // must start without that fixture session or route/auth requests can race.
  // Leave the old page first: a page from an earlier login can still send a query (the dashboard
  // refetches when the active student changes), and one sent after the cookie is cleared gets a 401
  // that the browser error guard reports.
  await page.goto("about:blank");
  await page.context().clearCookies({ name: "session" });
  await page.goto("/login");
  await page.waitForLoadState("networkidle");
  const loginId = page.getByTestId("login-id");
  const loginPassword = page.getByTestId("login-password");
  await loginId.fill(username);
  await expect(loginId).toHaveValue(username);
  await loginPassword.fill(password);
  await expect(loginPassword).toHaveValue(password);
  await page.getByTestId("login-submit").click();
  await expect(page.getByTestId("dashboard")).toBeVisible({ timeout: 15_000 });
};

const logoutViaUi = async (page: Page) => {
  await page.evaluate(() => window.scrollTo(0, 0));
  const logoutButton = page.locator('[data-testid="logout"]:visible').first();
  await expect(logoutButton).toBeVisible();
  await logoutButton.click();
};

const regressionWarningPatterns = [
  /hydration failed/i,
  /PressResponder/i,
  /Pressable child/i,
  /do not provide a visible label/i,
];

export const test = base.extend<{
  testing: TestingApi;
  browserErrorGuard: void;
  /** A test that visits a page which answers 404 on purpose, such as a missing course. */
  expectMissingPages: boolean;
  /** A test whose page sends a post the server refuses on purpose, such as the feedback dialog's honeypot. */
  expectRefusedFeedbackPost: boolean;
  /**
   * Suffixes of API request URLs whose refused response (4xx) a test expects on purpose, such as
   * a stale record the browser logs as a failed resource.
   */
  expectRefusedApi: string[];
}>({
  expectMissingPages: [false, { option: true }],
  expectRefusedFeedbackPost: [false, { option: true }],
  expectRefusedApi: [[], { option: true }],
  browserErrorGuard: [
    async ({ page, expectMissingPages, expectRefusedFeedbackPost, expectRefusedApi }, use) => {
      // The pages load DM Sans from Google Fonts, and the home page a photo from Gravatar. A test
      // must not depend on the internet: a failed request is a console error the guard below would
      // count. Tests get no web font and an empty photo.
      await page.route(/^https:\/\/fonts\.(googleapis|gstatic)\.com\//, (route) =>
        route.fulfill({ status: 200, contentType: "text/css", body: "" }),
      );
      await page.route("https://www.gravatar.com/**", (route) =>
        route.fulfill({
          status: 200,
          contentType: "image/svg+xml",
          body: '<svg xmlns="http://www.w3.org/2000/svg"/>',
        }),
      );
      const browserErrors: string[] = [];
      const handleConsole = (message: ConsoleMessage) => {
        const type = message.type();
        const text = message.text();
        if (
          type === "error" ||
          (type === "warning" && regressionWarningPatterns.some((pattern) => pattern.test(text)))
        ) {
          const { url, lineNumber, columnNumber } = message.location();
          // Chromium's built-in PDF viewer, which runs in the PDF preview iframe
          // (MaterialPreview), intermittently fails to load
          // chrome://resources/css/text_defaults_md.css. These URLs belong to
          // Chromium's own pages; no app or test code can cause or fix them.
          if (url.startsWith("chrome://") || url.startsWith("chrome-extension://")) return;
          // A page that answers 404 for a missing record is logged by the browser at the page's own
          // URL. Only a test that asks for a missing page may see that one; a missing script or image
          // still fails.
          if (expectMissingPages && text.includes("status of 404") && url === page.url()) return;
          // A post the server refuses on purpose (the feedback dialog's honeypot) is logged by the
          // browser at the endpoint's own URL. Only a test that expects the refusal may see that
          // one; any other failed response still fails.
          if (
            expectRefusedFeedbackPost &&
            text.includes("status of 400") &&
            url.endsWith("/api/feedback")
          )
            return;
          // An API request a test refuses on purpose (a stale record, a duplicate) is logged the
          // same way, at the endpoint's URL. Only the suffixes the test names are allowed.
          if (
            expectRefusedApi.some(
              (suffix) =>
                url.includes(suffix) && /the server responded with a status of 4\d\d/.test(text),
            )
          )
            return;
          const source = url ? ` (${url}:${lineNumber}:${columnNumber})` : "";
          browserErrors.push(`console.${type}: ${text}${source}`);
        }
      };
      const handlePageError = (error: Error) => {
        browserErrors.push(`pageerror: ${error.stack ?? error.message}`);
      };

      page.on("console", handleConsole);
      page.on("pageerror", handlePageError);

      await use();

      page.off("console", handleConsole);
      page.off("pageerror", handlePageError);
      expect(browserErrors, `Unexpected browser errors:\n${browserErrors.join("\n\n")}`).toEqual(
        [],
      );
    },
    { auto: true },
  ],
  testing: async ({ page }, use) => {
    function qs(params: Record<string, string | undefined>) {
      const s = new URLSearchParams();
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined) s.set(k, v);
      }
      return s.toString();
    }

    async function get(path: string, params: Record<string, string | undefined> = {}) {
      const q = qs(params);
      const url = `${api_url}/api/testing/${path}${q ? `?${q}` : ""}`;
      const res = await page.request.get(url, { maxRedirects: 0 });
      const succeeded = res.ok() || (res.status() >= 300 && res.status() < 400);
      if (!succeeded) {
        expect(succeeded, `testing/${path} failed: ${await res.text()}`).toBe(true);
      }
      return res;
    }

    function redirectUrl(res: Awaited<ReturnType<typeof get>>): string {
      const location = res.headers()["location"];
      expect(location, "testing endpoint did not return a redirect location").toBeTruthy();
      return new URL(location!, api_url).toString();
    }

    const testing: TestingApi = {
      async login({ role = "admin", onboarded, ...opts } = {}) {
        const q = qs({
          username: "test_admin",
          ...opts,
          role: role ?? "null",
          onboarded: onboarded === undefined ? undefined : String(onboarded),
        });
        const res = await fetch(`${api_url}/api/testing/login?${q}`, {
          redirect: "manual",
        });
        const succeeded = res.ok || (res.status >= 300 && res.status < 400);
        if (!succeeded) {
          throw new Error(`testing/login failed: ${await res.text()}`);
        }

        const sessionCookie = res.headers
          .get("set-cookie")
          ?.match(/(?:^|;\s*)session=([^;]+)/)?.[1];
        if (!sessionCookie) throw new Error("testing/login did not return a session cookie");
        await page.context().addCookies([{ name: "session", value: sessionCookie, url: api_url }]);
      },

      async clear() {
        await get("clear");
      },

      async seedSubmission(data) {
        const res = await page.request.post(`${api_url}/api/testing/seed-submission`, { data });
        expect(res.ok(), `testing/seed-submission failed: ${await res.text()}`).toBe(true);
        return ((await res.json()) as { submissionId: string }).submissionId;
      },

      async seedCourse(data) {
        const res = await page.request.post(`${api_url}/api/testing/seed-course`, {
          data,
        });
        expect(res.ok(), `testing/seed-course failed: ${await res.text()}`).toBe(true);
        return ((await res.json()) as { courseId: string }).courseId;
      },

      async seedMaterial(data) {
        const res = await page.request.post(`${api_url}/api/testing/seed-material`, {
          data,
        });
        expect(res.ok(), `testing/seed-material failed: ${await res.text()}`).toBe(true);
        return ((await res.json()) as { materialId: string }).materialId;
      },

      async enroll(username, courseTitle) {
        await get("enroll", { username, course_title: courseTitle });
      },

      async assignMaterial(username, materialTitle, assignedTrackIndex) {
        await get("assign-material", {
          username,
          material_title: materialTitle,
          assigned_track_index: assignedTrackIndex?.toString(),
        });
      },

      async seedFamily(data = {}) {
        await get("seed-family", data);
      },

      async seedMileageSettings(data) {
        const res = await page.request.post(`${api_url}/api/testing/seed-mileage-settings`, {
          data,
        });
        expect(res.ok(), `testing/seed-mileage-settings failed: ${await res.text()}`).toBe(true);
      },

      async seedCredit(data) {
        await get("seed-credit", { ...data, amount_cents: data.amount_cents.toString() });
      },

      async seedBill(data) {
        await get("seed-bill", {
          username: data.username,
          total_cents: data.total_cents.toString(),
        });
      },

      async seedSubscription(data) {
        await get("seed-subscription", {
          username: data.username,
          plan: data.plan,
          status: data.status,
          period_end_days: data.periodEndInDays?.toString(),
          cancel_at_period_end: data.cancelAtPeriodEnd?.toString(),
        });
      },

      async seedFamilyMembership(data) {
        await get("seed-family-membership", {
          username: data.username,
          family_slug: data.family_slug,
          is_owner: data.is_owner?.toString(),
          is_billing_contact: data.is_billing_contact?.toString(),
        });
      },

      async seedInvitation(data) {
        const res = await get("seed-invitation", data);
        return redirectUrl(res);
      },

      async seedDeleteAccountLink(data) {
        const res = await get("seed-delete-account", {
          username: data.username,
        });
        return redirectUrl(res);
      },

      async magicLink(username) {
        const res = await get("magic-link", { username });
        return redirectUrl(res);
      },

      async invitationLink(email) {
        const res = await get("invitation-link", { email });
        return redirectUrl(res);
      },

      async expireInvitation(email) {
        await get("expire-invitation", { email });
      },

      async seedLesson(data) {
        await get("seed-lesson", {
          ...data,
          duration_minutes: data.duration_minutes?.toString(),
        });
      },

      async signInAsGoogle(data) {
        await get("sign-in-as-google", data);
      },

      async seedStudioRates(rates) {
        const res = await page.request.post(`${api_url}/api/testing/seed-studio-rates`, {
          data: rates,
        });
        expect(res.ok(), `testing/seed-studio-rates failed: ${await res.text()}`).toBe(true);
      },

      async connectCalendar() {
        await get("connect-calendar");
      },

      async payBookingDeposit(username) {
        await get("pay-booking-deposit", { username });
      },

      async payBill(username, amount_cents) {
        await get("pay-bill", { username, amount_cents: amount_cents.toString() });
      },

      async payLifetimePass(username) {
        await get("pay-lifetime-pass", { username });
      },

      async seedRate(data) {
        await get("seed-rate", {
          ...data,
          rate_cents: data.rate_cents.toString(),
          duration_minutes: data.duration_minutes?.toString(),
        });
      },

      async seedMessage(data) {
        const res = await page.request.post(`${api_url}/api/testing/seed-message`, { data });
        expect(res.ok(), `testing/seed-message failed: ${await res.text()}`).toBe(true);
      },

      async setTestimonialReminder(data) {
        await get("testimonial-reminder", {
          username: data.username,
          prompt_enabled: data.prompt_enabled?.toString(),
          next_prompt_at: data.next_prompt_at,
        });
      },
    };

    await testing.clear();
    await use(testing);
  },
});

export { expect, loginViaUi, logoutViaUi };
