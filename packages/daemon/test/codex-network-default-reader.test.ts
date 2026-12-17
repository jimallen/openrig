import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { spawn } from "node:child_process";
import { afterEach, describe, it, expect, vi } from "vitest";
import { codexNetworkDefaultReader } from "../src/domain/provider/codex/codex-network-default.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { createNodeCodexAppServer } from "../src/adapters/node-codex-app-server.js";
import { must } from "./helpers/must.js";

function requiredPath(): string {
  const value = process.env["PATH"];
  if (value === undefined) throw new Error("test requires PATH to run its fixture");
  return value;
}

it("refuses to build the fixture launch path when PATH is absent", () => {
  const saved = process.env["PATH"];
  try {
    delete process.env["PATH"];
    expect(requiredPath).toThrow("test requires PATH to run its fixture");
  } finally {
    if (saved === undefined) delete process.env["PATH"]; else process.env["PATH"] = saved;
  }
});

// #275 — the production reader against a fake `codex` on a temporary PATH. The fake speaks the
// app-server JSON-lines exchange from the architecture review's 0.160.0 records and behaves as
// told by mode.json beside it. No real Codex, credentials or network.

const FAKE_CODEX = `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path"), { spawn } = require("node:child_process");
const dir = __dirname, mode = JSON.parse(fs.readFileSync(path.join(dir, "mode.json"), "utf8"));
fs.writeFileSync(path.join(dir, "seen.json"), JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(),
  HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME, PATH: process.env.PATH, marker: process.env.ILU0_PARENT, pid: process.pid }));
if (mode.grandchild) {
  const g = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "grandchild.pid"), String(g.pid));
}
if (mode.ignoreTerm) process.on("SIGTERM", () => {});
if (mode.exitEarly) process.exit(0);
const received = [];
let buf = "";
const out = (x) => process.stdout.write(JSON.stringify(x) + "\\n");
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const msg = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    received.push(msg); fs.writeFileSync(path.join(dir, "received.json"), JSON.stringify(received));
    if (mode.hang) continue;
    if (msg.method === "initialize") { out({ method: "some/notification", params: {} }); out({ id: msg.id, result: { userAgent: "fake/0.0.0" } }); }
    else if (msg.method === "config/read") out(mode.configError ? { id: msg.id, error: { code: -32603, message: "failed to read configuration layers" } } : { id: msg.id, result: mode.config });
    else if (msg.method === "configRequirements/read") out({ id: msg.id, result: mode.requirements });
  }
});
process.stdin.on("end", () => { if (!mode.ignoreEof) process.exit(0); });
if (mode.ignoreEof) setInterval(() => {}, 1000);
`;

const FLOOR_CONFIG = {
  config: { sandbox_mode: "workspace-write", sandbox_workspace_write: null, default_permissions: null, profile: null },
  origins: { sandbox_mode: { name: { type: "sessionFlags" }, version: "sha256:session" } },
  layers: [{ name: { type: "sessionFlags" }, version: "sha256:session" }],
};
const USER_FALSE_CONFIG = {
  ...FLOOR_CONFIG,
  config: { ...FLOOR_CONFIG.config, sandbox_workspace_write: { writable_roots: [], network_access: false, exclude_tmpdir_env_var: false, exclude_slash_tmp: false } },
  origins: { ...FLOOR_CONFIG.origins, "sandbox_workspace_write.network_access": { name: { type: "user", file: "/u/.codex/config.toml", profile: null }, version: "sha256:u" } },
};

interface FakeSeen {
  argv: string[];
  cwd: string;
  HOME?: string;
  CODEX_HOME?: string;
  PATH?: string;
  marker?: string;
  pid: number;
}

const cleanups: (() => void)[] = [];
afterEach(() => { vi.unstubAllEnvs(); while (cleanups.length) must(cleanups.pop())(); });

function fakeCodex(mode: Record<string, unknown>) {
  const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "or275-"));
  cleanups.push(() => { fs.rmSync(root, { recursive: true, force: true }); });
  const bin = nodePath.join(root, "bin");
  const cwd = nodePath.join(root, "seat dir");
  const home = nodePath.join(root, "home");
  fs.mkdirSync(bin); fs.mkdirSync(cwd); fs.mkdirSync(home);
  // `codex` is a tiny sh wrapper that records its own pid at once and then execs the node fake (same pid),
  // so a test can name the reader's process even when the deadline fires before node has finished starting.
  fs.writeFileSync(nodePath.join(bin, "codex.js"), FAKE_CODEX);
  fs.writeFileSync(nodePath.join(bin, "codex"),
    `#!/bin/sh\necho $$ > "$(dirname "$0")/shell.pid"\nexec ${JSON.stringify(process.execPath)} "$(dirname "$0")/codex.js" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(nodePath.join(bin, "mode.json"), JSON.stringify({ config: FLOOR_CONFIG, requirements: { requirements: null }, ...mode }));
  const launchPath = `${bin}:${requiredPath()}`;
  const read = (file: string): unknown => JSON.parse(fs.readFileSync(nodePath.join(bin, file), "utf8"));
  return { bin, cwd, home, codexHome: nodePath.join(home, ".codex"), launchPath, read, exists: (file: string) => fs.existsSync(nodePath.join(bin, file)) };
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// A process the reader has killed leaves asynchronously (SIGKILL is delivered, then the kernel and the
// reaper finish): wait for the death itself, not for a number of milliseconds.
async function expectGone(pid: number, what: string): Promise<void> {
  await expect.poll(() => alive(pid), { timeout: 30_000, interval: 20, message: `${what} (pid ${String(pid)}) is gone` }).toBe(false);
}
// Where the test wants an ANSWER, the deadline must not be what decides the outcome: the reader returns
// the moment it has the answers, so a generous deadline costs a quiet machine nothing. (The 4 s default
// is production's; node start-up alone has exceeded it on a loaded host.)
const ANSWER_DEADLINE_MS = 60_000;
// The hang row needs its sh wrapper to have run `echo $$ > shell.pid` before the deadline kills the reader: 300 ms left a
// reader killed before its wrapper ran (no pid file, a false failure on a starved host); a second leaves a wide margin.
const NO_ANSWER_DEADLINE_MS = 1_000;

describe("#275 codexNetworkDefaultReader (fake codex)", () => {
  it("runs the seat's executable with its PATH, HOME, CODEX_HOME and cwd, and asks only for config", async () => {
    const f = fakeCodex({});
    vi.stubEnv("ILU0_PARENT", "inherited");
    const result = await codexNetworkDefaultReader(createNodeCodexAppServer(), { monotonicClock: nodeMonotonicClock, launchPath: f.launchPath, home: f.home, codexHome: f.codexHome, deadlineMs: ANSWER_DEADLINE_MS })(f.cwd);
    expect(result.apply).toBe(true);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
    const seen = f.read("seen.json") as FakeSeen;
    expect(seen).toMatchObject({ marker: "inherited" });
    expect(seen.argv).toEqual(["-c", 'sandbox_mode="workspace-write"', "-c", "features.plugins=false", "-c", "features.apps=false", "app-server"]);
    expect(fs.realpathSync(seen.cwd)).toBe(fs.realpathSync(f.cwd));
    expect({ HOME: seen.HOME, CODEX_HOME: seen.CODEX_HOME, PATH: seen.PATH }).toEqual({ HOME: f.home, CODEX_HOME: f.codexHome, PATH: f.launchPath });
    const received = f.read("received.json") as { id?: number; method: string; params: Record<string, unknown> }[];
    expect(received.map((m) => m.method)).toEqual(["initialize", "initialized", "config/read", "configRequirements/read"]);
    expect(must(received[0]).params).toMatchObject({ capabilities: { experimentalApi: true } });
    expect(must(received[2]).params).toEqual({ includeLayers: true, cwd: f.cwd });
    await expectGone(seen.pid, "the reader");
  });

  it("an explicit opt-out is preserved", async () => {
    const f = fakeCodex({ config: USER_FALSE_CONFIG });
    const result = await codexNetworkDefaultReader(createNodeCodexAppServer(), { monotonicClock: nodeMonotonicClock, launchPath: f.launchPath, deadlineMs: ANSWER_DEADLINE_MS })(f.cwd);
    expect(result).toMatchObject({ apply: false, reason: "network access is set explicitly in Codex configuration" });
  });

  it("an RPC error is not success, even though the process would exit 0", async () => {
    const f = fakeCodex({ configError: true });
    const result = await codexNetworkDefaultReader(createNodeCodexAppServer(), { monotonicClock: nodeMonotonicClock, launchPath: f.launchPath, deadlineMs: ANSWER_DEADLINE_MS })(f.cwd);
    expect(result).toMatchObject({ apply: false, reason: "codex app-server returned an error for request 2" });
  });

  it("no answer by the deadline adds nothing, and the reader is gone", async () => {
    const f = fakeCodex({ hang: true });
    const result = await codexNetworkDefaultReader(createNodeCodexAppServer(), { monotonicClock: nodeMonotonicClock, launchPath: f.launchPath, deadlineMs: NO_ANSWER_DEADLINE_MS, graceMs: 200 })(f.cwd);
    expect(result).toMatchObject({ apply: false, reason: `codex app-server did not answer within ${String(NO_ANSWER_DEADLINE_MS)} ms` });
    expect(result.elapsedMs).toBeGreaterThanOrEqual(NO_ANSWER_DEADLINE_MS);
    // The deadline can fire before node has started (the wrapper has already named the pid), so the pid
    // comes from the wrapper, not from the node fake's seen.json.
    await expect.poll(() => f.exists("shell.pid"), { timeout: 30_000, interval: 20, message: "the wrapper recorded its pid" }).toBe(true);
    await expectGone(Number(fs.readFileSync(nodePath.join(f.bin, "shell.pid"), "utf8")), "the reader");
  });

  it("a reader that ignores EOF and TERM is killed, and an unrelated process survives", async () => {
    const unrelated = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    cleanups.push(() => { try { unrelated.kill("SIGKILL"); } catch { /* gone */ } });
    const f = fakeCodex({ ignoreEof: true, ignoreTerm: true });
    const result = await codexNetworkDefaultReader(createNodeCodexAppServer(), { monotonicClock: nodeMonotonicClock, launchPath: f.launchPath, deadlineMs: ANSWER_DEADLINE_MS, graceMs: 200 })(f.cwd);
    expect(result.apply).toBe(true); // it answered; cleanup is separate from the decision
    await expectGone((f.read("seen.json") as FakeSeen).pid, "the reader");
    expect(alive(must(unrelated.pid))).toBe(true);
  });

  it("cleanup reaches the reader's own descendants after it exits", async () => {
    const f = fakeCodex({ grandchild: true });
    const result = await codexNetworkDefaultReader(createNodeCodexAppServer(), { monotonicClock: nodeMonotonicClock, launchPath: f.launchPath, graceMs: 200, deadlineMs: ANSWER_DEADLINE_MS })(f.cwd);
    expect(result.apply).toBe(true);
    const grandchild = Number(fs.readFileSync(nodePath.join(f.bin, "grandchild.pid"), "utf8"));
    await expectGone(grandchild, "the reader's grandchild");
  });

  it("a missing executable or an early exit adds nothing", async () => {
    const f = fakeCodex({ exitEarly: true });
    expect(await codexNetworkDefaultReader(createNodeCodexAppServer(), { monotonicClock: nodeMonotonicClock, launchPath: f.launchPath, deadlineMs: ANSWER_DEADLINE_MS })(f.cwd))
      .toMatchObject({ apply: false, reason: "codex app-server exited before answering" });
    const empty = fs.mkdtempSync(nodePath.join(os.tmpdir(), "or275-empty-"));
    cleanups.push(() => { fs.rmSync(empty, { recursive: true, force: true }); });
    const missing = await codexNetworkDefaultReader(createNodeCodexAppServer(), { monotonicClock: nodeMonotonicClock, launchPath: empty })(f.cwd);
    expect(missing).toMatchObject({ apply: false });
    expect(!missing.apply && missing.reason).toMatch(/could not start/);
  });

  it("does not block the daemon's event loop while Codex starts", async () => {
    const f = fakeCodex({ hang: true });
    let settled = false;
    const pending = codexNetworkDefaultReader(createNodeCodexAppServer(), { monotonicClock: nodeMonotonicClock, launchPath: f.launchPath, deadlineMs: 400, graceMs: 100 })(f.cwd).then((r) => { settled = true; return r; });
    let ticked = false;
    setTimeout(() => { ticked = true; }, 10);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(ticked).toBe(true);
    expect(settled).toBe(false);
    expect((await pending).apply).toBe(false);
  });
});
