#!/usr/bin/env bun
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, connect, type ListenOptions, type NetConnectOpts } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream";

// Runs a command in a network namespace of its own: `bun scripts/privateNetwork.ts <command> [args]`.
//
// Chromium cancels its open requests with net::ERR_NETWORK_CHANGED, requests to 127.0.0.1
// included, when a network interface is added or removed. On the host that happens each time any
// container starts or stops. Inside the namespace the interfaces stay as this script made them.
//
// The namespace has its own loopback, so the command reaches nothing on the host or the internet
// except the test database. That connection crosses on a Unix socket, which a network namespace
// does not separate: this process relays the socket to the database, and a second copy of the
// script, inside the namespace, relays the database's usual address to the socket.

const [mode, ...rest] = process.argv.slice(2);
if (mode === "--inside") await inside(rest);
else if (mode) await outside([mode, ...rest]);
else throw new Error("usage: bun scripts/privateNetwork.ts <command> [args]");

async function outside(command: string[]) {
  const directory = mkdtempSync(join(tmpdir(), "private-network-"));
  process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
  const socket = join(directory, "database");
  await relay({ path: socket }, databaseAddress());
  const enter = ["--map-current-user", "--keep-caps", "--net", "--"];
  run("unshare", [...enter, process.execPath, import.meta.path, "--inside", socket, ...command]);
}

async function inside([socket, command, ...args]: string[]) {
  if (!socket || !command) throw new Error("--inside needs a socket and a command");
  const ip = (...words: string[]) => execFileSync("ip", words, { stdio: "inherit" });
  ip("link", "set", "lo", "up");
  // With loopback alone, Chromium reports navigator.onLine as false. A dummy interface with a
  // documentation address makes it true. With no IPv6 link-local address, which the kernel would
  // assign a moment later, the interface does not change after this.
  ip("link", "add", "dummy0", "type", "dummy");
  ip("link", "set", "dummy0", "addrgenmode", "none");
  ip("address", "add", "192.0.2.1/24", "dev", "dummy0");
  ip("link", "set", "dummy0", "up");
  await relay(databaseAddress(), { path: socket });
  run(command, args);
}

function databaseAddress() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL is required; run `bun run db:up`");
  const { hostname, port } = new URL(url);
  return { host: hostname, port: Number(port || 5432) };
}

async function relay(from: ListenOptions, to: NetConnectOpts) {
  // pipeline closes both sockets when either one ends or fails.
  const server = createServer((client) => pipeline(client, connect(to), client, () => {}));
  await once(server.listen(from), "listening");
}

/** Runs the command and exits with its status. */
function run(command: string, args: string[]) {
  const child = spawn(command, args, { stdio: "inherit" });
  // The terminal sends Ctrl-C to the command too, so wait for it to stop. SIGTERM reaches only
  // this process, so pass it on.
  process.on("SIGINT", () => {});
  process.on("SIGTERM", () => child.kill("SIGTERM"));
  child.on("error", (error) => {
    console.error(error);
    process.exit(1);
  });
  child.on("exit", (code) => process.exit(code ?? 1));
}
