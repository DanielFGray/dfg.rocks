#!/usr/bin/env bun
import { spawn, spawnSync } from "node:child_process";
import { migrateTestDatabase, testDatabaseEnv } from "./testDatabase.js";

// E2E runs against the production build, so tests see what ships and no file
// write can trigger a dev-server reload mid-test. The server still runs with
// NODE_ENV=test, which mounts the testing API at runtime.
const port = process.env.PLAYWRIGHT_VITE_PORT || process.env.VITE_PORT || "4174";
const childEnv: NodeJS.ProcessEnv = {
  ...process.env,
  ...testDatabaseEnv(),
  // Vite inlines VITE_* variables at build time, so the build needs the E2E origin.
  VITE_ROOT_URL: `http://127.0.0.1:${port}`,
  // Stripe is faked in NODE_ENV=test (server/services/stripeFake.ts). The key only has to be set;
  // no request reaches Stripe.
  STRIPE_SECRET_KEY: "sk_test_e2e_fake",
  // The testing API signs the webhook events it sends (pay-booking-deposit) with this secret.
  STRIPE_WEBHOOK_SECRET: "whsec_e2e_fake",
  // Google Calendar is faked too (server/services/googleCalendarFake.ts); the token refresh needs
  // client credentials to be set, and the fake accepts any.
  GOOGLE_CALENDAR_CLIENT_ID: "e2e-fake-client",
  GOOGLE_CALENDAR_CLIENT_SECRET: "e2e-fake-secret",
  // OpenRouteService is faked too (server/services/openRouteServiceFake.ts); the key only has to be set.
  OPENROUTESERVICE_API_KEY: "e2e-fake-key",
  HOST: "127.0.0.1",
  PORT: port,
};

migrateTestDatabase();

const build = spawnSync("bun", ["run", "build"], { env: childEnv, stdio: "inherit" });
if (build.status !== 0) process.exit(build.status ?? 1);

const server = spawn("bun", ["server/main.ts"], { env: childEnv, stdio: "inherit" });

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => server.kill(signal));
}

server.on("error", (error) => {
  console.error("E2E server failed to start:", error);
  process.exit(1);
});

server.on("exit", (code) => process.exit(code ?? 0));
