import path from "node:path";
import { test, expect, loginViaUi } from "./helpers.js";

const notationFixturePath = path.join(process.cwd(), "e2e", "fixtures", "fixture-score.musicxml");

test.describe("assignments management", () => {
  test("admin can assign a material from the assignments page", async ({ page, testing }) => {
    await testing.login();
    await testing.login({
      username: "test_assignment_student_admin",
      role: "student",
      name: "Admin Assignment Student",
    });
    await testing.seedMaterial({
      title: "Test Assignment Material Admin",
      original_filename: "admin-assignment.musicxml",
      mime_type: "application/octet-stream",
      source_file_path: notationFixturePath,
      visibility: "course",
    });

    await loginViaUi(page, "test_admin", "testpassword123");
    await page.getByTestId("nav-assignments").click();

    await expect(page.getByRole("heading", { name: "Assignments" })).toBeVisible();

    const studentCard = page
      .getByTestId("assignment-student-card")
      .filter({ hasText: "Admin Assignment Student" });
    await expect(studentCard).toBeVisible();

    await studentCard.getByRole("button", { name: /\+ Assign/ }).click();

    const form = page.getByTestId("staff-assign-form");
    await expect(form).toBeVisible();
    await form.getByRole("combobox", { name: "Material" }).click();
    await page
      .getByRole("option", { name: /Test Assignment Material Admin/ })
      .first()
      .click();
    await form.getByRole("combobox", { name: "Assigned Track" }).click();
    await page.getByRole("option", { name: "Bass" }).click();
    await form.getByRole("button", { name: "Assign", exact: true }).click();

    await expect(studentCard.getByText("Test Assignment Material Admin")).toBeVisible({
      timeout: 10_000,
    });
    await expect(studentCard.getByText("Playback 0m 00s")).toBeVisible();
    await expect(studentCard.getByText("Bass")).toBeVisible();
  });

  test("the page loads every student in one request and a change refetches one student", async ({
    page,
    testing,
  }) => {
    await testing.login();
    await testing.seedMaterial({
      title: "Test: Bulk Material",
      original_filename: "bulk.musicxml",
      mime_type: "application/octet-stream",
      source_file_path: notationFixturePath,
      visibility: "course",
    });
    await testing.seedMaterial({
      title: "Test: Bulk Extra",
      original_filename: "bulk-extra.pdf",
      visibility: "course",
    });
    const students = ["one", "two", "three"];
    for (const key of students) {
      await testing.login({
        username: `test_bulk_student_${key}`,
        role: "student",
        name: `Bulk Student ${key}`,
      });
      await testing.assignMaterial(`test_bulk_student_${key}`, "Test: Bulk Material", 0);
    }
    await loginViaUi(page, "test_admin", "testpassword123");

    // This counts the page's own requests. The realtime stream refetches when it connects, so
    // it is held unanswered.
    await page.route("**/api/events", () => {});
    const apiRequests: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      // The layout's own requests (messages, push, realtime) are not this page's.
      if (!/^\/api\/(assignments|admin|practice)/.test(url.pathname)) return;
      apiRequests.push(`${request.method()} ${url.pathname}${url.search}`);
    });
    await page.goto("/assignments");

    const cards = page.getByTestId("assignment-student-card").filter({ hasText: "Bulk Student" });
    await expect(cards).toHaveCount(students.length);
    await expect(cards.getByText("Test: Bulk Material")).toHaveCount(students.length);
    expect(apiRequests).toEqual(["GET /api/assignments/students"]);

    apiRequests.length = 0;
    const card = cards.filter({ hasText: "Bulk Student two" });
    await card.getByRole("button", { name: /\+ Assign/ }).click();
    const form = page.getByTestId("staff-assign-form");
    await form.getByRole("combobox", { name: "Material" }).click();
    await page.getByRole("option", { name: /Test: Bulk Extra/ }).click();
    await form.getByRole("button", { name: "Assign", exact: true }).click();
    await expect(card.getByText("Test: Bulk Extra")).toBeVisible();
    await expect(form).toBeHidden();

    const studentRefetch = /^GET \/api\/assignments\/students\?student_id=[0-9a-f-]{36}$/;
    expect(apiRequests).toEqual([
      expect.stringMatching(/^POST \/api\/assignments\/students\/[0-9a-f-]{36}\/assign$/),
      expect.stringMatching(studentRefetch),
    ]);
  });

  test("student assignments refresh in realtime after an admin assignment", async ({
    browser,
    testing,
  }) => {
    await testing.login();
    await testing.login({
      username: "test_assignment_student_realtime",
      role: "student",
      name: "Realtime Assignment Student",
    });
    await testing.seedMaterial({
      title: "Realtime Assignment Material",
      original_filename: "realtime-assignment.pdf",
      visibility: "course",
    });

    const studentContext = await browser.newContext();
    const adminContext = await browser.newContext();
    const studentPage = await studentContext.newPage();
    const adminPage = await adminContext.newPage();

    try {
      await loginViaUi(studentPage, "test_assignment_student_realtime", "testpassword123");
      await studentPage.getByTestId("nav-assignments").click();
      await expect(studentPage.getByRole("heading", { name: "My Assignments" })).toBeVisible();
      await expect(
        studentPage.getByText("No assignments yet. Your teacher will assign materials here."),
      ).toBeVisible();

      await loginViaUi(adminPage, "test_admin", "testpassword123");
      await adminPage.getByTestId("nav-assignments").click();

      const studentCard = adminPage
        .getByTestId("assignment-student-card")
        .filter({ hasText: "Realtime Assignment Student" });
      await expect(studentCard).toBeVisible();

      await studentCard.getByRole("button", { name: /\+ Assign/ }).click();

      const form = adminPage.getByTestId("staff-assign-form");
      await expect(form).toBeVisible();
      await form.getByRole("combobox", { name: "Material" }).click();
      await adminPage
        .getByRole("option", { name: /Realtime Assignment Material/ })
        .first()
        .click();
      await form.getByRole("button", { name: "Assign" }).click();

      await expect(studentCard.getByText("Realtime Assignment Material")).toBeVisible({
        timeout: 10_000,
      });
      await expect(
        studentPage
          .getByTestId("assignment-material-card")
          .filter({ hasText: "Realtime Assignment Material" }),
      ).toBeVisible({ timeout: 15_000 });
    } finally {
      await Promise.all([studentContext.close(), adminContext.close()]);
    }
  });

  test("teacher sees staff assignment UI and can assign a material", async ({ page, testing }) => {
    await testing.login();
    await testing.login({
      username: "test_assignment_teacher",
      role: "teacher",
      name: "Teacher User",
    });
    await testing.login({
      username: "test_assignment_student_teacher",
      role: "student",
      name: "Teacher Assignment Student",
    });
    await testing.seedMaterial({
      title: "Test Assignment Material Teacher",
      original_filename: "teacher-assignment.pdf",
      visibility: "course",
    });

    await loginViaUi(page, "test_assignment_teacher", "testpassword123");
    await page.getByTestId("nav-assignments").click();

    await expect(page.getByRole("heading", { name: "Assignments" })).toBeVisible();

    const studentCard = page
      .getByTestId("assignment-student-card")
      .filter({ hasText: "Teacher Assignment Student" });
    await expect(studentCard).toBeVisible();

    await studentCard.getByRole("button", { name: /\+ Assign/ }).click();

    const form = page.getByTestId("staff-assign-form");
    await expect(form).toBeVisible();
    await form.getByRole("combobox", { name: "Material" }).click();
    await page
      .getByRole("option", { name: /Test Assignment Material Teacher/ })
      .first()
      .click();
    await form.getByRole("button", { name: "Assign" }).click();

    await expect(studentCard.getByText("Test Assignment Material Teacher")).toBeVisible({
      timeout: 10_000,
    });
  });

  // Regression: the production bundle once inlined alphaTab's audio worklet as a data: URL,
  // which cannot import alphaTab's core, so Play made no sound and the clock never moved.
  test("student plays an assigned score", async ({ page, testing }) => {
    await testing.login();
    await testing.login({
      username: "test_assignment_student_playback",
      role: "student",
      name: "Playback Student",
    });
    await testing.seedMaterial({
      title: "Test: Playback Material",
      original_filename: "playback.musicxml",
      mime_type: "application/octet-stream",
      source_file_path: notationFixturePath,
      visibility: "course",
    });
    await testing.assignMaterial("test_assignment_student_playback", "Test: Playback Material", 1);

    await loginViaUi(page, "test_assignment_student_playback", "testpassword123");
    await page.getByTestId("nav-assignments").click();
    await page
      .getByTestId("assignment-open-link")
      .filter({ hasText: "Test: Playback Material" })
      .click();

    // The end time appears once the score is loaded and its MIDI generated.
    const time = page.getByTestId("alphatab-time");
    await expect(time).not.toHaveText(/ \/ 0:00$/, { timeout: 15_000 });
    await page.getByRole("button", { name: "Play" }).click();
    await expect(time).not.toHaveText(/^0:00 /, { timeout: 10_000 });
  });

  test("student uses self-reviews instead of manual practice buttons", async ({
    page,
    testing,
  }) => {
    await testing.login();
    await testing.login({
      username: "test_assignment_student_progress",
      role: "student",
      name: "Progress Student",
    });
    await testing.seedMaterial({
      title: "Test: Student Review Material",
      original_filename: "student-review.musicxml",
      mime_type: "application/octet-stream",
      source_file_path: notationFixturePath,
      visibility: "course",
    });
    await testing.assignMaterial(
      "test_assignment_student_progress",
      "Test: Student Review Material",
      1,
    );

    await loginViaUi(page, "test_assignment_student_progress", "testpassword123");
    await page.getByTestId("nav-assignments").click();

    await expect(page.getByRole("button", { name: "Practiced" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Mark Complete" })).toHaveCount(0);

    const materialCard = page
      .getByTestId("assignment-material-card")
      .filter({ hasText: "Test: Student Review Material" });
    await expect(materialCard).toBeVisible();
    await expect(materialCard.getByText("Bass")).toBeVisible();
    await page
      .getByTestId("assignment-open-link")
      .filter({ hasText: "Test: Student Review Material" })
      .click();
    await expect(page.getByTestId("assignment-detail")).toBeVisible();
    await expect(page.getByText("student-review.musicxml · Bass")).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Track" })).toHaveValue("1", {
      timeout: 15_000,
    });

    await expect(page.getByText("No self-reviews yet.")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Save Review" })).toHaveCount(0);
    // The only rating group left is the Self-Assessment one; the review group (paired with
    // "Save Review") stays hidden until the student has listened through the piece.
    await expect(page.getByRole("radiogroup", { name: "Self-assessment" })).toBeVisible();
    await expect(page.getByRole("radio", { name: "Rate 4 out of 5" })).toHaveCount(1);
  });

  test("star rating is a labelled radio group that the arrow keys drive", async ({
    page,
    testing,
  }) => {
    await testing.login();
    await testing.login({
      username: "test_assignment_student_rating_keys",
      role: "student",
      name: "Rating Keys Student",
    });
    await testing.seedMaterial({
      title: "Test: Rating Keys Material",
      original_filename: "rating-keys.musicxml",
      mime_type: "application/octet-stream",
      source_file_path: notationFixturePath,
      visibility: "course",
    });
    await testing.assignMaterial(
      "test_assignment_student_rating_keys",
      "Test: Rating Keys Material",
      0,
    );

    await loginViaUi(page, "test_assignment_student_rating_keys", "testpassword123");
    await page.getByTestId("nav-assignments").click();
    await page
      .getByTestId("assignment-open-link")
      .filter({ hasText: "Test: Rating Keys Material" })
      .click();
    await expect(page.getByTestId("assignment-detail")).toBeVisible();

    // A notation assignment's review group stays locked until the student has reviewed it.
    const materialId = page.url().split("/").pop();
    const review = await page.request.post(`/api/assignments/${materialId}/reviews`, {
      data: { stars: 2 },
      headers: { "x-requested-with": "dfg" },
    });
    expect(review.status()).toBe(200);

    const group = page.getByRole("radiogroup", { name: "Rate your progress" });
    await expect(group).toBeVisible({ timeout: 10_000 });
    const stars = group.getByRole("radio");
    await expect(stars).toHaveCount(5);
    await expect(stars.nth(2)).not.toBeChecked();

    await stars.nth(2).focus();
    await page.keyboard.press("ArrowRight");
    await expect(stars.nth(3)).toBeChecked();
    await page.keyboard.press("ArrowLeft");
    await expect(stars.nth(2)).toBeChecked();
  });

  test("self-assessment arrow keys move the rating without saving until Space", async ({
    page,
    testing,
  }) => {
    await testing.login();
    await testing.login({
      username: "test_assignment_student_rating_save",
      role: "student",
      name: "Rating Save Student",
    });
    await testing.seedMaterial({
      title: "Test: Rating Save Material",
      original_filename: "rating-save.musicxml",
      mime_type: "application/octet-stream",
      source_file_path: notationFixturePath,
      visibility: "course",
    });
    await testing.assignMaterial(
      "test_assignment_student_rating_save",
      "Test: Rating Save Material",
      0,
    );

    await loginViaUi(page, "test_assignment_student_rating_save", "testpassword123");
    await page.getByTestId("nav-assignments").click();
    await page
      .getByTestId("assignment-open-link")
      .filter({ hasText: "Test: Rating Save Material" })
      .click();
    await expect(page.getByTestId("assignment-detail")).toBeVisible();

    const ratePayloads: number[] = [];
    page.on("request", (request) => {
      if (!request.url().includes("/api/practice-logs/rate")) return;
      const rating = request.postDataJSON()?.rating;
      if (typeof rating === "number") ratePayloads.push(rating);
    });

    const group = page.getByRole("radiogroup", { name: "Self-assessment" });
    await expect(group).toBeVisible();
    const stars = group.getByRole("radio");
    await expect(stars).toHaveCount(5);

    await stars.nth(0).focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await expect(stars.nth(3)).toBeChecked();

    // Arrow keys move the selection, but must not commit it.
    await page.waitForTimeout(250);
    expect(ratePayloads).toHaveLength(0);

    await page.keyboard.press(" ");
    await expect.poll(() => ratePayloads).toEqual([4]);
    await expect(page.getByText("Saved!")).toBeVisible();
  });

  test("notation assignment shows the server-drawn score until the player draws, and in print", async ({
    page,
    testing,
  }) => {
    await testing.login();
    await testing.login({
      username: "test_assignment_student_static",
      role: "student",
      name: "Static Score Student",
    });
    await testing.seedMaterial({
      title: "Test: Static Score Material",
      original_filename: "static-score.musicxml",
      mime_type: "application/octet-stream",
      source_file_path: notationFixturePath,
      visibility: "course",
    });
    await testing.assignMaterial(
      "test_assignment_student_static",
      "Test: Static Score Material",
      0,
    );

    await loginViaUi(page, "test_assignment_student_static", "testpassword123");
    await page.getByTestId("nav-assignments").click();
    await page
      .getByTestId("assignment-open-link")
      .filter({ hasText: "Test: Static Score Material" })
      .click();
    await expect(page.getByTestId("assignment-detail")).toBeVisible();

    // The swap must not show an empty player: record what the player holds at
    // the moment it is marked ready.
    await page.addInitScript(() => {
      new MutationObserver((records) => {
        const ready = records.find((r) => (r.target as Element).hasAttribute("data-player-ready"));
        if (ready) {
          const drawn = (ready.target as Element).querySelectorAll(".at-frame-player svg").length;
          document.documentElement.dataset.playerSvgsAtSwap = String(drawn);
        }
      }).observe(document, { subtree: true, attributeFilter: ["data-player-ready"] });
    });
    // While the score file downloads, the player cannot draw, so the static
    // score shows.
    let releaseScoreFile = () => {};
    const scoreFileReleased = new Promise<void>((resolve) => {
      releaseScoreFile = resolve;
    });
    await page.route("**/api/materials/*/download", async (route) => {
      await scoreFileReleased;
      await route.continue();
    });
    await page.reload();
    await expect(page.locator(".at-frame-static svg.at-static-part").first()).toBeVisible();
    await expect(page.locator(".at-frame[data-player-ready]")).toHaveCount(0);

    releaseScoreFile();
    await expect(page.locator(".at-frame[data-player-ready]")).toBeVisible({ timeout: 15_000 });
    await expect(page.locator(".at-frame-static")).toBeHidden();
    await expect(page.locator("html")).not.toHaveAttribute("data-player-svgs-at-swap", "0");
    await expect(page.locator("html")).toHaveAttribute("data-player-svgs-at-swap", /^\d+$/);

    await page.emulateMedia({ media: "print" });
    await expect(page.locator(".at-frame-static svg.at-static-part").first()).toBeVisible();
    await expect(page.locator(".at-frame-player")).toBeHidden();
  });

  // The pages' server functions build these responses, apart from /api/assignments.
  test("a student's pages are served with their saved listening time", async ({
    page,
    testing,
  }) => {
    await testing.login();
    await testing.login({
      username: "test_assignment_student_listened",
      role: "student",
      name: "Listened Student",
    });
    await testing.seedMaterial({
      title: "Test: Listened Material",
      original_filename: "listened.musicxml",
      mime_type: "application/octet-stream",
      source_file_path: notationFixturePath,
      visibility: "course",
    });
    await testing.assignMaterial("test_assignment_student_listened", "Test: Listened Material", 0);
    await loginViaUi(page, "test_assignment_student_listened", "testpassword123");
    const [assignment] = await (await page.request.get("/api/assignments")).json();
    const saved = await page.request.post(`/api/assignments/${assignment.id}/playback`, {
      data: { seconds: 4321 },
      headers: { "x-requested-with": "dfg" },
    });
    expect(saved.status()).toBe(200);

    for (const path of ["/assignments", `/assignments/${assignment.id}`, "/dashboard"]) {
      const html = await (await page.request.get(path)).text();
      expect(html, path).toContain("listened_seconds:4321");
    }
  });

  test("realtime refreshes keep saved self-reviews and do not draw the score again", async ({
    page,
    testing,
  }) => {
    await testing.login();
    await testing.login({
      username: "test_assignment_student_refresh",
      role: "student",
      name: "Refresh Student",
    });
    await testing.seedMaterial({
      title: "Test: Refresh Material",
      original_filename: "refresh.musicxml",
      mime_type: "application/octet-stream",
      source_file_path: notationFixturePath,
      visibility: "course",
    });
    await testing.assignMaterial("test_assignment_student_refresh", "Test: Refresh Material", 0);

    await loginViaUi(page, "test_assignment_student_refresh", "testpassword123");
    await page.getByTestId("nav-assignments").click();
    await page
      .getByTestId("assignment-open-link")
      .filter({ hasText: "Test: Refresh Material" })
      .click();
    await expect(page.locator(".at-frame")).toBeVisible();

    // Each save below sends a realtime event, which reruns the page loader. A drawn score is
    // the only response that carries musicFontSize.
    let serverFnResponses = 0;
    const drawsAfterOpen: string[] = [];
    page.on("response", async (response) => {
      if (!response.url().includes("/_serverFn/")) return;
      const body = await response.text().catch(() => "");
      serverFnResponses += 1;
      if (body.includes("musicFontSize")) drawsAfterOpen.push(response.url());
    });
    const materialId = page.url().split("/").pop();
    for (const seconds of [5, 5]) {
      const saved = await page.request.post(`/api/assignments/${materialId}/playback`, {
        data: { seconds },
        headers: { "x-requested-with": "dfg" },
      });
      expect(saved.status()).toBe(200);
    }
    await expect.poll(() => serverFnResponses).toBeGreaterThanOrEqual(2);
    expect(drawsAfterOpen).toEqual([]);

    const review = await page.request.post(`/api/assignments/${materialId}/reviews`, {
      data: { stars: 4 },
      headers: { "x-requested-with": "dfg" },
    });
    expect(review.status()).toBe(200);

    await expect(page.getByLabel("4 out of 5 stars")).toBeVisible();
    await page.reload();
    await expect(page.getByLabel("4 out of 5 stars")).toBeVisible();
  });
});
