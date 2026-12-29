import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

const vitePort = process.env.PLAYWRIGHT_VITE_PORT || process.env.VITE_PORT || "4174";
const baseURL = `http://127.0.0.1:${vitePort}`;
const root = dirname(fileURLToPath(import.meta.url));

// Chromium watches the host's network interfaces over a NETLINK_ROUTE socket. Any interface
// change on the host, such as another container's Docker bridge or veth being added or removed,
// cancels queued requests with net::ERR_NETWORK_CHANGED: both local assets and modules from
// the e2e server and Google Fonts. Preload a shim that fails that socket, so Chromium takes
// its "assume always online" path and network changes never abort a test's requests.
const noNetlink = compileNoNetlinkShim();
const browserEnv = noNetlink
  ? ({
      ...process.env,
      LD_PRELOAD: process.env.LD_PRELOAD ? `${noNetlink}:${process.env.LD_PRELOAD}` : noNetlink,
    } as Record<string, string>)
  : undefined;

function compileNoNetlinkShim(): string | undefined {
  if (process.platform !== "linux") return undefined;
  const source = join(root, "e2e/fixtures/no_netlink.c");
  const dir = join(root, "node_modules/.cache/dfg-rocks");
  const target = join(dir, "no_netlink.so");
  if (existsSync(target) && statSync(target).mtimeMs >= statSync(source).mtimeMs) return target;
  mkdirSync(dir, { recursive: true });
  const temp = `${target}.${process.pid}.tmp`;
  execFileSync(
    process.env.CC || "cc",
    ["-shared", "-fPIC", "-Wall", "-Wextra", "-o", temp, source, "-ldl"],
    {
      stdio: "inherit",
    },
  );
  renameSync(temp, target);
  return target;
}

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  reporter: "list",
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
          ...(browserEnv ? { env: browserEnv } : {}),
        },
      },
    },
  ],
  webServer: {
    command: "bun run e2e:server",
    url: baseURL,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
