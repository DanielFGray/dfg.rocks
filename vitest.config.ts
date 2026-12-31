import { configDefaults, defineConfig } from "vitest/config";

const shared = {
  setupFiles: ["./server/test/setup.ts"],
  testTimeout: 60_000,
  hookTimeout: 300_000,
};
// The seed fills an empty database only, so its tests run before any other test writes to it.
// Group numbers start at 1: with one worker, vitest runs a group numbered 0 after all the others.
const seeds = "server/test/seeds.test.ts";
// A message with no recipient goes to any staff account in the database, and goes with that account
// when it is deleted. The API tests send one, so they run while no other test file deletes staff.
const api = "server/test/api.test.ts";

export default defineConfig({
  test: {
    globalSetup: ["./server/test/globalSetup.ts"],
    projects: [
      { test: { ...shared, name: "seeds", include: [seeds], sequence: { groupOrder: 1 } } },
      { test: { ...shared, name: "api", include: [api], sequence: { groupOrder: 2 } } },
      {
        test: {
          ...shared,
          name: "app",
          include: ["server/test/**/*.test.ts", "app/**/*.test.ts", "worker/email/**/*.test.ts"],
          // *.bun.test.ts files use bun:test and run under `bun test` (see test:bun).
          exclude: [...configDefaults.exclude, "server/test/**/*.bun.test.ts", seeds, api],
          sequence: { groupOrder: 3 },
        },
      },
    ],
  },
});
