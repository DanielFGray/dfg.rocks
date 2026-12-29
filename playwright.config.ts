import { defineConfig, devices } from "@playwright/test";

const vitePort = process.env.PLAYWRIGHT_VITE_PORT || process.env.VITE_PORT || "4174";
const baseURL = `http://127.0.0.1:${vitePort}`;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  reporter: "list",
  // Playwright's default per-test budget is 30 s. The first test of the run pays
  // the cold start (first navigation, asset loads, hydration) while the machine
  // may be oversubscribed by other sessions, and under load that has eaten the
  // whole 30 s inside the first goto + waitForLoadState("networkidle") alone.
  // Measured cold-start cost on the server itself is under a second (see task
  // log ts-aabd89), so the budget, not the server, is what fails. 120 s matches
  // the webServer timeout.
  timeout: 120_000,
  use: {
    baseURL,
    trace: "on-first-retry",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        launchOptions: {
          executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH || "/usr/bin/chromium",
        },
      },
    },
  ],
  webServer: {
    command: "bun run e2e:server",
    url: baseURL,
    reuseExistingServer: false,
    // Startup is migrate, codegen, the production build and the server's layer
    // launch, all CPU-bound. Under machine load from other sessions (load 32
    // seen on an 8-core box) that chain has exceeded 120 s before the server
    // ever answered, killing the run before a test starts. 300 s covers it.
    timeout: 300_000,
  },
});
