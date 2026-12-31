import { configDefaults, defineConfig } from "vitest/config";

const shared = {
  setupFiles: ["./server/test/setup.ts"],
  testTimeout: 60_000,
  hookTimeout: 300_000,
};
// The seed fills an empty database only, so its tests run before any other test writes to it.
const seeds = "server/test/seeds.test.ts";

export default defineConfig({
  test: {
    globalSetup: ["./server/test/globalSetup.ts"],
    projects: [
      { test: { ...shared, name: "seeds", include: [seeds], sequence: { groupOrder: 0 } } },
      {
        test: {
          ...shared,
          name: "app",
          include: ["server/test/**/*.test.ts", "app/**/*.test.ts", "worker/email/**/*.test.ts"],
          // *.bun.test.ts files use bun:test and run under `bun test` (see test:bun).
          exclude: [...configDefaults.exclude, "server/test/**/*.bun.test.ts", seeds],
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
