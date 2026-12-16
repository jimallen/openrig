import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { daemonCommand } from "../src/commands/daemon.js";
import { getDaemonStatus, STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";

const SAMPLE_SCHEMA = {
  version: "146_watchdog_delivery_retry.sql",
  appliedCount: 143,
};

let root = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "d3a7-cli-status-"));
  const home = join(root, "private");
  mkdirSync(home);
  vi.stubEnv("HOME", root);
  vi.stubEnv("OPENRIG_HOME", home);
  vi.stubEnv("RIGGED_HOME", undefined);
  for (const key of ["OPENRIG_URL", "RIGGED_URL", "OPENRIG_HOST", "RIGGED_HOST", "OPENRIG_PORT", "RIGGED_PORT"]) {
    vi.stubEnv(key, undefined);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  rmSync(root, { recursive: true, force: true });
});

function makeLifecycleDeps(
  healthBody: unknown,
  opts?: { hasState?: boolean; processLiveness?: "alive" | "unknown" },
): LifecycleDeps {
  const state = { pid: 4242, host: "127.0.0.1", port: 18433, startedAt: "2026-12-06T00:00:00Z" };
  const hasState = opts?.hasState === true;
  const processLiveness = opts?.processLiveness;
  return {
    fetchListenerHealth: () => Promise.reject(new Error("unexpected listener probe")),
    spawn: vi.fn(),
    fetch: vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve(healthBody) })),
    kill: vi.fn(() => true),
    readFile: vi.fn((p: string) => (hasState && p === STATE_FILE ? JSON.stringify(state) : null)),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn((p: string) => hasState && p === STATE_FILE),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 0),
    isProcessAlive: vi.fn(() => true),
    ...(processLiveness !== undefined ? { processLiveness: () => processLiveness } : {}),
    sleep: () => Promise.resolve(),
  };
}

async function runDaemonStatus(lifecycle: LifecycleDeps, json: boolean): Promise<string> {
  const out = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
  try {
    await new Command()
      .addCommand(daemonCommand(lifecycle))
      .parseAsync(["node", "rig", "daemon", "status", ...(json ? ["--json"] : [])]);
    return out.mock.calls.map((args) => args.join(" ")).join("\n");
  } finally {
    out.mockRestore();
  }
}

describe("workspaces-d3a7: rig daemon status surfaces applied schema from /healthz", () => {
  it("keeps daemon URL userinfo out of status JSON", async () => {
    vi.stubEnv("OPENRIG_URL", "https://alice:synthetic-secret-e9nvl@host.invalid:7433");
    const output = await runDaemonStatus(makeLifecycleDeps({ status: "ok" }), true);
    expect(output).toContain('"url":"https://host.invalid:7433"');
    expect(output).not.toContain("synthetic-secret-e9nvl");
  });
  it.each(["explicit URL", "configured endpoint", "unknown PID", "alive PID"] as const)(
    "getDaemonStatus preserves /healthz schema on the %s path",
    async (mode) => {
      vi.stubEnv("OPENRIG_URL", mode === "explicit URL" ? "http://127.0.0.1:18433" : "");
      vi.stubEnv("OPENRIG_HOST", "127.0.0.1");
      vi.stubEnv("OPENRIG_PORT", "18433");
      const lifecycle = makeLifecycleDeps(
        { status: "ok", pid: 4242, schema: SAMPLE_SCHEMA },
        {
          hasState: mode === "unknown PID" || mode === "alive PID",
          processLiveness: mode === "unknown PID" ? "unknown" : "alive",
        },
      );
      const status = await getDaemonStatus(lifecycle);
      expect(status.state).toBe("running");
      expect(status).toHaveProperty("schema", SAMPLE_SCHEMA);
    },
  );

  it("preserves both eventLoop and schema when /healthz returns both (healthy and starved)", async () => {
    vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:18433");
    const healthy = makeLifecycleDeps({
      status: "ok",
      pid: 4242,
      eventLoop: { lagMeanMs: 2, lagP99Ms: 5, utilization: 0.1, lastTickAgeMs: 10, healthy: true },
      schema: SAMPLE_SCHEMA,
    });
    expect(await getDaemonStatus(healthy)).toMatchObject({
      state: "running",
      healthy: true,
      schema: SAMPLE_SCHEMA,
    });

    const starved = makeLifecycleDeps({
      status: "ok",
      pid: 4242,
      eventLoop: { lagMeanMs: 900, lagP99Ms: 1500, utilization: 0.99, lastTickAgeMs: 4000, healthy: false },
      schema: SAMPLE_SCHEMA,
    });
    expect(await getDaemonStatus(starved)).toMatchObject({
      state: "running",
      healthy: false,
      reason: "event-loop-starved",
      schema: SAMPLE_SCHEMA,
    });
    const starvedHuman = await runDaemonStatus(starved, false);
    expect(starvedHuman).toContain("  schema: 146_watchdog_delivery_retry.sql (143 applied)");
  });

  it("rig daemon status --json includes schema when /healthz reports it", async () => {
    vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:18433");
    const lifecycle = makeLifecycleDeps({ status: "ok", pid: 4242, schema: SAMPLE_SCHEMA });
    const parsed: unknown = JSON.parse(await runDaemonStatus(lifecycle, true));
    expect(parsed).toMatchObject({
      state: "running",
      running: true,
      port: 18433,
      schema: SAMPLE_SCHEMA,
    });
  });

  it("rig daemon status human output prints schema line (including empty 0-applied state)", async () => {
    vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:18433");
    const populated = makeLifecycleDeps({ status: "ok", pid: 4242, schema: SAMPLE_SCHEMA });
    expect(await runDaemonStatus(populated, false)).toBe(
      "Daemon running on port 18433\n  schema: 146_watchdog_delivery_retry.sql (143 applied)",
    );

    const empty = makeLifecycleDeps({ status: "ok", pid: 4242, schema: { version: null, appliedCount: 0 } });
    expect(await runDaemonStatus(empty, false)).toBe("Daemon running on port 18433\n  schema: none (0 applied)");
  });

  it.each([
    ["absent schema", { status: "ok", pid: 4242 }],
    ["count=0 with non-null version", { status: "ok", pid: 4242, schema: { version: "146_a.sql", appliedCount: 0 } }],
    ["count>0 with null version", { status: "ok", pid: 4242, schema: { version: null, appliedCount: 1 } }],
    ["count>0 with blank version", { status: "ok", pid: 4242, schema: { version: "   ", appliedCount: 1 } }],
    ["negative count", { status: "ok", pid: 4242, schema: { version: null, appliedCount: -1 } }],
    ["non-integer count", { status: "ok", pid: 4242, schema: { version: "001_a.sql", appliedCount: 1.5 } }],
  ])("omits schema cleanly when /healthz has %s", async (_label, healthBody) => {
    vi.stubEnv("OPENRIG_URL", "http://127.0.0.1:18433");
    const lifecycle = makeLifecycleDeps(healthBody);
    const parsed: unknown = JSON.parse(await runDaemonStatus(lifecycle, true));
    expect(parsed).not.toHaveProperty("schema");
    expect(await runDaemonStatus(lifecycle, false)).toBe("Daemon running on port 18433");
  });
});
