import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";
import { daemonCommand } from "../src/commands/daemon.js";
import type { LifecycleDeps } from "../src/daemon-lifecycle.js";

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "status-json-"));
  const home = join(root, "private"); mkdirSync(home);
  vi.stubEnv("HOME", root); vi.stubEnv("OPENRIG_HOME", home); vi.stubEnv("RIGGED_HOME", undefined);
  for (const key of ["OPENRIG_URL", "RIGGED_URL", "OPENRIG_HOST", "RIGGED_HOST", "OPENRIG_PORT", "RIGGED_PORT"]) vi.stubEnv(key, undefined);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); process.exitCode = undefined; rmSync(root, { recursive: true, force: true }); });
function deps(mode: "running" | "stopped" | "unverified", state?: { pid: number; host: string; port: number }): LifecycleDeps {
  return {
    fetchListenerHealth: () => Promise.reject(new Error("unexpected listener probe")),
    spawn: vi.fn(),
    fetch: vi.fn(() => {
      if (mode === "stopped") return Promise.reject(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
      if (mode === "unverified") return Promise.reject(Object.assign(new Error("blocked"), { code: "EACCES" }));
      return Promise.resolve({ ok: true });
    }),
    kill: vi.fn(() => true), readFile: vi.fn(() => state ? JSON.stringify(state) : null),
    writeFile: vi.fn(), removeFile: vi.fn(), exists: vi.fn(() => state !== undefined), mkdirp: vi.fn(), openForAppend: vi.fn(() => 0),
    isProcessAlive: vi.fn(() => true), sleep: () => Promise.resolve(),
  };
}
async function status(lifecycle: LifecycleDeps, json = true) {
  const out = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
  try { await new Command().addCommand(daemonCommand(lifecycle)).parseAsync(["node", "rig", "daemon", "status", ...(json ? ["--json"] : [])]); return out.mock.calls.map(x => x.join(" ")).join("\n"); }
  finally { out.mockRestore(); }
}
async function statusJson(lifecycle: LifecycleDeps): Promise<{ url: string | null }> {
  return JSON.parse(await status(lifecycle)) as { url: string | null };
}
describe("rig daemon status JSON", () => {
  it("reports explicit URL and the same endpoint the CLI client dials", async () => {
    vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:18123");
    const result = await statusJson(deps("running"));
    expect(result).toMatchObject({ state: "running", running: true, port: 18123, url: new DaemonClient().baseUrl });
    expect(result.url).toBe("http://127.0.0.1:18123");
  });
  it("prefers a recorded daemon URL over configured host and port", async () => {
    const home = join(root, "private"); const state = { pid: process.pid, host: "127.0.0.2", port: 18124, startedAt: "2026-01-01T00:00:00Z" };
    writeFileSync(join(home, "daemon.json"), JSON.stringify(state), { mode: 0o600 });
    vi.stubEnv("OPENRIG_HOST", "127.0.0.3"); vi.stubEnv("OPENRIG_PORT", "18125");
    const result = await statusJson(deps("running", state));
    expect(result).toMatchObject({ state: "running", running: true, port: 18124, url: new DaemonClient().baseUrl });
    expect(result.url).toBe("http://127.0.0.2:18124");
  });
  it("formats configured IPv6 and represents a refused endpoint as stopped", async () => {
    vi.stubEnv("OPENRIG_HOST", "::1"); vi.stubEnv("OPENRIG_PORT", "18126");
    const result = await statusJson(deps("stopped"));
    expect(result).toMatchObject({ state: "stopped", running: false, port: 18126, url: new DaemonClient().baseUrl });
    expect(result.url).toBe("http://[::1]:18126");
  });
  it("does not claim an unverified endpoint is stopped", async () => {
    vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:18127");
    const result = await statusJson(deps("unverified"));
    expect(result).toMatchObject({ state: "unverified", running: null, port: 18127, url: new DaemonClient().baseUrl });
  });
  it("reports no endpoint for an unnamed private home", async () => {
    const result = await statusJson(deps("stopped"));
    expect(result).toMatchObject({ state: "stopped", running: false, port: null, url: null });
  });
  it("reports the implied HTTPS port while retaining the explicit URL", async () => {
    vi.stubEnv("OPENRIG_URL", "https://example.invalid/path");
    const result = await statusJson(deps("running"));
    expect(result).toMatchObject({ running: true, port: 443, url: "https://example.invalid/path" });
  });
  it("keeps human-readable status unchanged", async () => {
    vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:18128");
    expect(await status(deps("running"), false)).toBe("Daemon running on port 18128");
  });
});
