// OPR.0.4.1.29 — command-level `rig auth` surface: --runtime axis + structured output wiring.
// (Secret-leak coverage lives in codex-auth-leakhunt.test.ts; lib semantics in the other suites.)
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { authCommand } from "../src/commands/auth.js";

const NOW = () => "2026-06-26T00:00:00Z";
let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "codexauth-cmd-"));
});
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

// Capture stdout/stderr + the resulting process.exitCode for one invocation, never poisoning the runner.
async function run(subArgs: string[]): Promise<{ out: string; code: number | undefined }> {
  const chunks: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origExit = process.exitCode;
  process.exitCode = undefined;
  console.log = (...a: unknown[]) => void chunks.push(a.map(String).join(" "));
  console.error = (...a: unknown[]) => void chunks.push(a.map(String).join(" "));
  let code: number | undefined;
  try {
    const cmd = authCommand({ env: { CODEX_HOME: home, HOME: home }, loginStatus: () => "unavailable", now: NOW });
    await cmd.parseAsync(subArgs, { from: "user" });
    code = process.exitCode;
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exitCode = origExit;
  }
  return { out: chunks.join("\n"), code };
}

describe("rig auth command surface (OPR.0.4.1.29)", () => {
  it("--runtime non-codex is rejected on every verb (harness = flag, MVP codex only)", async () => {
    for (const v of [["status"], ["list"], ["save", "p"], ["switch", "p"], ["validate", "p"], ["seats", "list"]]) {
      const { out, code } = await run([...v, "--runtime", "claude-code"]);
      expect(out).toContain("unsupported_runtime");
      expect(code).toBe(1);
    }
  });

  it("status reports structured presence fields (no secrets) on an empty CODEX_HOME", async () => {
    const { out } = await run(["status"]);
    expect(out).toContain(`codex_home: ${home}`);
    expect(out).toContain("active_auth_present: no");
    expect(out).toContain("saved_profiles: 0");
    expect(out).toContain("login_status: unavailable");
    expect(out).toContain("server_refresh_verified: false");
    expect(out).toContain("copied auth.json can be stale");
  });

  it("save without an active auth.json fails with a structured reason + exit 1", async () => {
    const { out, code } = await run(["save", "work"]);
    expect(out).toContain("not_configured");
    expect(code).toBe(1);
  });

  it("labels saved profiles as snapshots and switching one as an unverified refresh", async () => {
    fs.writeFileSync(path.join(home, "auth.json"), "{}", { mode: 0o600 });
    const saved = await run(["save", "work"]);
    expect(saved.code).toBeUndefined();
    expect(saved.out).toContain("can become stale");
    const switched = await run(["switch", "work"]);
    expect(switched.code).toBeUndefined();
    expect(switched.out).toContain("may hold stale refresh tokens");
    expect(switched.out).toContain("codex login");
  });

  it("seats output carries the labels-are-not-proof-of-live-account disclaimer", async () => {
    await run(["seats", "set", "--seat", "a@r", "--rig", "r", "--profile", "work"]);
    const { out } = await run(["seats", "list"]);
    expect(out).toMatch(/not.*(proof|prove)|metadata/i);
    const report = await run(["seats", "report"]);
    expect(report.out).toMatch(/not.*(proof|prove)|metadata/i);
  });

  it("invalid profile name fails closed (whitelist)", async () => {
    const { out, code } = await run(["validate", "../escape"]);
    expect(out).toContain("invalid_profile");
    expect(code).toBe(1);
  });
});

// verify-sec2 (o9o.182 FAIL 2): a seat registry the credential rule refuses must say which file and the fix, not a bare unsafe_path,
// and `seats list` must not turn the refusal into an empty list.
describe("rig auth seats: a refused registry is named with its fix (workspaces-o9o.182)", () => {
  const linkedRegistry = () => {
    const elsewhere = path.join(home, "planted.tsv");
    fs.writeFileSync(elsewhere, "seat\trig\truntime\tcwd\tauth_profile\tupdated_ts\n", { mode: 0o600 });
    const registry = path.join(home, "auth-seat-registry.tsv");
    fs.symlinkSync(elsewhere, registry);
    return registry;
  };
  it("seats set on a symlinked registry fails naming the file and why", async () => {
    const registry = linkedRegistry();
    const { out, code } = await run(["seats", "set", "--seat", "dev1@rig", "--rig", "rig", "--profile", "work"]);
    expect(code).toBe(1);
    expect(out).toContain("unsafe_path");
    expect(out).toContain(registry);
    expect(out).toMatch(/symbolic link/);
  });
  it("seats list on a symlinked registry fails naming the file and why, instead of listing nothing", async () => {
    const registry = linkedRegistry();
    const { out, code } = await run(["seats", "list"]);
    expect(code).toBe(1);
    expect(out).toContain(registry);
    expect(out).toMatch(/symbolic link/);
  });
});
