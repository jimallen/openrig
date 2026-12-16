import { afterEach, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync, spawn } from "node:child_process";
import http from "node:http";
import { Command } from "commander";
import { writeTextAtomically } from "../src/atomic-text-write.js";
import { exportCommand } from "../src/commands/export.js";
import { STATE_FILE } from "../src/daemon-lifecycle.js";
import { allowFetchTarget, resetFetchAllowlist } from "./fetch-guard.js";
import { assertFixtureScopedHome } from "./live-daemon-guard.js";

const failure = vi.hoisted(() => ({ active: false, inspectStaging: false, stagingMode: undefined as number | undefined, createModes: [] as number[] }));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs") & { default: typeof import("node:fs") }>();
  const writeFileSync = (...args: Parameters<typeof fs.writeFileSync>) => {
    if (failure.inspectStaging && typeof args[0] === "number") failure.stagingMode = actual.fstatSync(args[0]).mode & 0o777;
    if (failure.active) {
      failure.active = false;
      actual.writeFileSync(args[0], "partial YAML");
      throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
    }
    actual.writeFileSync(...args);
  };
  // The mode each file is created with (openSync's third argument), recorded while a row inspects staging.
  const openSync = (...args: Parameters<typeof fs.openSync>) => {
    if (failure.inspectStaging && typeof args[2] === "number") failure.createModes.push(args[2]);
    return actual.openSync(...args);
  };
  return { ...actual, writeFileSync, openSync, default: { ...actual.default, writeFileSync, openSync } };
});
let dir: string | undefined;
afterEach(() => { failure.active = false; failure.inspectStaging = false; failure.stagingMode = undefined; failure.createModes = []; if (dir) fs.rmSync(dir, { recursive: true, force: true }); });
it("preserves an existing export and removes staging after a partial failed write", () => {
  dir = fs.mkdtempSync(join(tmpdir(), "export-atomic-"));
  const target = join(dir, "rig.yaml");
  fs.writeFileSync(target, "name: original\n");
  failure.active = true;
  expect(() => { writeTextAtomically(target, "name: replacement\n", "export"); }).toThrow(/no space left/);
  expect(fs.readFileSync(target, "utf8")).toBe("name: original\n");
  expect(fs.readdirSync(dir)).toEqual(["rig.yaml"]);
});
it("retains export symlinks and target permissions on successful replacement", () => {
  dir = fs.mkdtempSync(join(tmpdir(), "export-atomic-"));
  const target = join(dir, "saved.yaml"), link = join(dir, "rig.yaml");
  fs.writeFileSync(target, "name: original\n"); fs.chmodSync(target, 0o640); fs.symlinkSync(target, link);
  writeTextAtomically(link, "name: replacement\n", "export");
  expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  expect(fs.readFileSync(target, "utf8")).toBe("name: replacement\n");
  if (process.platform !== "win32") expect(fs.statSync(target).mode & 0o777).toBe(0o640);
  expect(fs.readdirSync(dir).sort()).toEqual(["rig.yaml", "saved.yaml"]);
});
it.skipIf(process.platform === "win32")("keeps staging names within native filename limits", () => {
  dir = fs.mkdtempSync(join(tmpdir(), "export-atomic-"));
  const name = "r".repeat(250) + ".yaml";
  const target = join(dir, name);
  fs.writeFileSync(target, "name: original\n");
  writeTextAtomically(target, "name: replacement\n", "export");
  expect(fs.readFileSync(target, "utf8")).toBe("name: replacement\n");
  expect(fs.readdirSync(dir)).toEqual([name]);
});
it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("overwrites a native write-only export without requiring read access", () => {
  dir = fs.mkdtempSync(join(tmpdir(), "export-atomic-"));
  const target = join(dir, "rig.yaml");
  fs.writeFileSync(target, "name: original\n"); fs.chmodSync(target, 0o200);
  writeTextAtomically(target, "name: replacement\n", "export");
  expect(fs.statSync(target).mode & 0o777).toBe(0o200);
  fs.chmodSync(target, 0o600);
  expect(fs.readFileSync(target, "utf8")).toBe("name: replacement\n");
});
it.skipIf(process.platform === "win32")("writes content to a native FIFO without replacing it or delivering an empty EOF", async () => {
  dir = fs.mkdtempSync(join(tmpdir(), "export-atomic-"));
  const target = join(dir, "rig.fifo"), content = "name: exported\n";
  execFileSync("mkfifo", [target]);
  const reader = spawn(process.execPath, ["-e", `
    const fs = require("node:fs");
    process.send("ready");
    const content = fs.readFileSync(process.argv[1], "utf8");
    process.send({ content });
    process.disconnect();
  `, target], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  const messages: Promise<string> = new Promise((resolve, reject) => {
    reader.on("message", (message) => {
      if (typeof message === "object" && "content" in message) resolve(String(message.content));
    });
    reader.on("error", reject);
    reader.once("exit", () => { reject(new Error("FIFO reader exited without content")); });
  });
  const timeout = setTimeout(() => reader.kill(), 5000);
  try {
    await new Promise<void>((resolve, reject) => {
      reader.once("message", () => { resolve(); });
      reader.once("error", reject);
      reader.once("exit", () => { reject(new Error("FIFO reader exited before opening")); });
    });
    writeTextAtomically(target, content, "export");
    expect(await messages).toBe(content);
    expect(fs.statSync(target).isFIFO()).toBe(true);
    expect(fs.readdirSync(dir)).toEqual(["rig.fifo"]);
  } finally {
    clearTimeout(timeout);
    reader.kill();
  }
});
it("uses the default export writer to preserve the saved spec after a partial write failure", async () => {
  assertFixtureScopedHome(dirname(STATE_FILE));
  dir = fs.mkdtempSync(join(tmpdir(), "export-atomic-"));
  const target = join(dir, "rig.yaml"), original = "name: original\n";
  const previousState = fs.existsSync(STATE_FILE) ? fs.readFileSync(STATE_FILE) : undefined;
  const server = http.createServer((req, res) => {
    res.end(req.url === "/healthz" ? "{}" : "schema_version: 1\nname: replacement\nnodes: []\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const port = (server.address() as { port: number }).port;
    allowFetchTarget(`http://127.0.0.1:${String(port)}`);
    fs.writeFileSync(STATE_FILE, JSON.stringify({ pid: process.pid, port, db: "fixture.sqlite", startedAt: new Date().toISOString() }));
    fs.writeFileSync(target, original);
    const program = new Command().addCommand(exportCommand());
    failure.active = true;
    await expect(program.parseAsync(["node", "rig", "export", "fixture", "-o", target])).rejects.toThrow(/no space left/);
    expect(fs.readFileSync(target, "utf8")).toBe(original);
    expect(fs.readdirSync(dir)).toEqual(["rig.yaml"]);
  } finally {
    failure.active = false;
    resetFetchAllowlist();
    if (previousState) fs.writeFileSync(STATE_FILE, previousState);
    else fs.unlinkSync(STATE_FILE);
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
  }
});
// A NEW file gets the mode the OS gives a 0666 create (0o666 & ~umask without an ACL); the shared test setup pins 022, so
// without these rows no test sees any other umask. Each row sets its own umask and restores it.
it.skipIf(process.platform === "win32").each([
  [0o077, 0o600], [0o022, 0o644], [0o002, 0o664],
])("creates a new file with mode 0666 & ~umask (umask %o -> %o)", (mask, expected) => {
  dir = fs.mkdtempSync(join(tmpdir(), "export-atomic-umask-"));
  const target = join(dir, "new.yaml");
  const before = process.umask(mask);
  failure.inspectStaging = true;
  try { writeTextAtomically(target, "name: new\n", "export"); } finally { process.umask(before); }
  expect(failure.stagingMode).toBe(0o600 & ~mask);
  expect(fs.statSync(target).mode & 0o777).toBe(expected);
});

// workspaces-oi4t.9 (no-deprecated, process.umask): pins (a)-(c) of the 09:01Z ruling; (d) is the census in the daemon's atomic-write-modes-census.test.ts.
it.skipIf(process.platform === "win32")("replacing an existing 0640 file creates the temp at 0600, stages at 0600, and keeps 0640 (b, c)", () => {
  dir = fs.mkdtempSync(join(tmpdir(), "export-atomic-existing-"));
  const target = join(dir, "rig.yaml");
  fs.writeFileSync(target, "name: old\n");
  fs.chmodSync(target, 0o640);
  failure.inspectStaging = true;
  writeTextAtomically(target, "name: new\n", "export");
  failure.inspectStaging = false;
  expect(failure.createModes.length).toBeGreaterThan(0);
  expect(failure.createModes.every((m) => m === 0o600), `created with ${failure.createModes.map((m) => m.toString(8)).join(",")}`).toBe(true);
  expect(failure.stagingMode).toBe(0o600);
  expect(fs.statSync(target).mode & 0o777).toBe(0o640);
  expect(fs.readFileSync(target, "utf8")).toBe("name: new\n");
});

/** A directory whose default ACL grants a named user rw and others nothing, or null where setfacl or ACLs are unavailable. */
function defaultAclDirectory(): string | null {
  if (process.platform !== "linux") return null;
  const probe = fs.mkdtempSync(join(tmpdir(), "export-atomic-acl-"));
  try {
    execFileSync("setfacl", ["-d", "-m", "u:nobody:rw,g::r,o::-", probe], { stdio: "ignore" });
    return probe;
  } catch {
    fs.rmSync(probe, { recursive: true, force: true });
    return null;
  }
}
const aclProbe = defaultAclDirectory();
if (aclProbe) fs.rmSync(aclProbe, { recursive: true, force: true });
const aclOf = (file: string) => execFileSync("getfacl", ["--omit-header", "--absolute-names", file], { encoding: "utf8" });

// Conditional: NOT RUN where setfacl is missing or the temp filesystem refuses a default ACL (named condition: aclProbe === null).
it.skipIf(aclProbe === null)("a new file in a default-ACL directory gets exactly the mode and ACL a plain write gives (a)", () => {
  const made = defaultAclDirectory();
  if (made === null) throw new Error("setfacl worked for the probe but not for this row");
  dir = made;
  const plain = join(dir, "plain.yaml");
  const target = join(dir, "atomic.yaml");
  fs.writeFileSync(plain, "name: new\n");
  writeTextAtomically(target, "name: new\n", "export");
  expect(fs.statSync(target).mode & 0o777).toBe(fs.statSync(plain).mode & 0o777);
  expect(aclOf(target)).toBe(aclOf(plain));
  expect(aclOf(plain)).toMatch(/^other::---$/m);
});
