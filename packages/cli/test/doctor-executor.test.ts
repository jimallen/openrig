import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Command } from "commander";
import { doctorCommand } from "../src/commands/doctor.js";
import { HC_TESTED_VERSION } from "../src/tmux-health.js";
import { must } from "./helpers/must.js";

const fixture = vi.hoisted(() => ({ home: "", exec: vi.fn<(command: string, options: { timeout?: number }) => string>(), readSeatProcesses: vi.fn(() => []) }));
// workspaces-o9o.185: rig doctor's own deps read every process on the host; here that reader is a fake, and a row checks doctor asks it.
vi.mock("../src/seat-process-environments.js", () => ({ readSeatProcesses: fixture.readSeatProcesses }));
vi.mock("node:child_process", async () => ({ ...await vi.importActual("node:child_process"), execSync: fixture.exec }));
vi.mock("../src/config-store.js", () => ({ ConfigStore: class {
  resolve() { return { daemon: { host: "127.0.0.1", port: 1 }, db: { path: path.join(fixture.home, "db.sqlite") }, transcripts: { enabled: false, path: path.join(fixture.home, "transcripts") } }; }
} }));
vi.mock("node:net", async () => {
  const actual = await vi.importActual<typeof import("node:net")>("node:net");
  class Socket {
    handlers: Map<string, () => void> = new Map();
    setTimeout() { /* noop */ }
    on(event: string, fn: () => void) { this.handlers.set(event, fn); }
    connect() { this.handlers.get("error")?.(); }
    destroy() { /* noop */ }
  }
  return { ...actual, default: { ...actual, Socket } };
});
const originalExit = process.exitCode;
beforeEach(() => {
  fixture.home = mkdtempSync(path.join(tmpdir(), "openrig-doctor-executor-"));
  vi.stubEnv("OPENRIG_HOME", fixture.home);
  vi.stubEnv("CODEX_HOME", path.join(fixture.home, "codex"));
  vi.stubEnv("HC_SOCKET", path.join(fixture.home, "no-core.sock"));  // doctor reads the core's socket: point it at none
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve({ ok: false })));
  vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
  fixture.exec.mockReset().mockImplementation((command: string, options: { timeout?: number }) => {
    // Deterministic slow-success discriminator: a newly imposed deadline would
    // turn an otherwise successful existing hc probe into a failure.
    if (command.startsWith("hc ") && options.timeout !== undefined) throw new Error("ETIMEDOUT: synthetic slow successful probe");
    if (command === "hc --version") return `hc ${HC_TESTED_VERSION}`;
    return "available";
  });
});
afterEach(() => {
  rmSync(fixture.home, { recursive: true, force: true });
  process.exitCode = originalExit;
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals();
});

describe("doctor default executor", () => {
  it("keeps existing probes unbounded while bounding only the new provider calls", async () => {
    await new Command().addCommand(doctorCommand()).parseAsync(["node", "rig", "doctor", "--json"]);
    const body = JSON.parse(must(vi.mocked(console.log).mock.calls[0], "first console.log call")[0] as string) as { checks: { name: string; status: string }[] };
    expect(body.checks.find((check) => check.name === "hc")?.status).toBe("pass");
    expect(body.checks.find((check) => check.name === "hc_core")?.status).toBe("pass");
    // rig doctor's own deps ask for the whole host (no root, no pids): the scan a test is never allowed to make (workspaces-o9o.185).
    expect(fixture.readSeatProcesses.mock.calls).toEqual([[]]);
    const calls = fixture.exec.mock.calls as [string, { timeout?: number }][];
    const prior = calls.filter(([command]) => !/^(claude|codex) /.test(command));
    expect(prior.some(([command]) => command === "hc --version")).toBe(true);
    // A health check names no tmux, and no hc command that would start a core.
    expect(prior.some(([command]) => /^tmux\b|^hc (server|--skill|schema)/.test(command))).toBe(false);
    expect(prior.every(([,options]) => !Object.hasOwn(options, "timeout"))).toBe(true);
    const auth = calls.filter(([command]) => /^(claude|codex) /.test(command));
    expect(auth.map(([command]) => command)).toEqual(["claude --version", "claude auth status", "codex --version", "codex login status"]);
    expect(auth.every(([,options]) => options.timeout === 30_000)).toBe(true);
  });

  it("explains unused-provider login failures in human output without changing the exit rule", async () => {
    const delegate = must(fixture.exec.getMockImplementation(), "fixture.exec implementation");
    fixture.exec.mockImplementation((command: string, options: { timeout?: number }) => {
      if (command === "codex login status") throw new Error("Not logged in");
      return delegate(command, options);
    });
    await new Command().addCommand(doctorCommand()).parseAsync(["node", "rig", "doctor"]);
    const text = vi.mocked(console.log).mock.calls.map(call => call.join(" ")).join("\n");
    expect(text).toContain("[FAIL] codex_auth:");
    expect(text).toContain("Only the harnesses selected for your project need a login; an unused harness does not.");
    expect(process.exitCode).toBe(1);
  });
});
