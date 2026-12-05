import { describe, it, expect, vi } from "vitest";
import type { ChildProcess } from "node:child_process";
import {
  getDaemonStatus,
  daemonStatusGuard,
  STATE_FILE,
  type LifecycleDeps,
  type DaemonState,
} from "../src/daemon-lifecycle.js";

// OPR.0.4.3.21 — getDaemonStatus reads event-loop wedge evidence from the
// enriched /healthz body and reports process-present/UNHEALTHY honestly.

function mockDeps(overrides?: Partial<LifecycleDeps>): LifecycleDeps {
  return { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
    spawn: vi.fn(() => ({ pid: 12345, unref: vi.fn() }) as unknown as ChildProcess),
    fetch: vi.fn(async () => ({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn(() => null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn(() => false),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
    sleep: async () => {},
    ...overrides,
  };
}

const RUNNING_STATE: DaemonState = {
  pid: 4242,
  port: 7433,
  host: "127.0.0.1",
  db: "x.db",
  startedAt: "2026-07-02T00:00:00Z",
};

function runningDeps(fetchImpl: (url: string) => Promise<{ ok: boolean; json?: () => Promise<unknown> }>): LifecycleDeps {
  return mockDeps({
    exists: vi.fn((p: string) => p === STATE_FILE),
    readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(RUNNING_STATE) : null)),
    isProcessAlive: vi.fn(() => true),
    fetch: vi.fn(fetchImpl),
  });
}

describe("getDaemonStatus — event-loop evidence", () => {
  it.each(["explicit URL", "configured endpoint", "unknown PID", "alive PID"]) (
    "%s keeps guided health refusal for its caller", async (path) => {
      const refusal = { error: "outside_tailnet", what_to_do: "Connect to the trusted tailnet.", detail: "health" };
      vi.stubEnv("OPENRIG_URL", path === "explicit URL" ? "http://192.0.2.1:7555" : "");
      vi.stubEnv("OPENRIG_PORT", "7555");
      vi.stubEnv("OPENRIG_HOST", "127.0.0.1");
      const hasState = path === "unknown PID" || path === "alive PID";
      const deps = mockDeps({
        exists: vi.fn((p: string) => hasState && p === STATE_FILE),
        readFile: vi.fn((p: string) => hasState && p === STATE_FILE ? JSON.stringify(RUNNING_STATE) : null),
        processLiveness: () => path === "unknown PID" ? "unknown" : "alive",
        fetch: vi.fn(() => Promise.resolve({ ok: false, json: () => Promise.resolve(refusal) })),
      });
      try {
        const status = await getDaemonStatus(deps);
        expect(status).toMatchObject({ state: "running", healthy: false, healthRefusal: refusal });
        expect(deps.fetch).toHaveBeenCalledTimes(1);
      } finally { vi.unstubAllEnvs(); }
    },
  );
  it.each([
    { name: "unguided response", response: { ok: false, json: () => Promise.resolve({ error: "unavailable" }) } },
    { name: "blank guidance", response: { ok: false, json: () => Promise.resolve({ what_to_do: "  " }) } },
    { name: "unreadable response", response: { ok: false, json: () => Promise.reject(new Error("invalid JSON")) } },
    { name: "no response body", response: { ok: false } },
    { name: "guided success", response: { ok: true, json: () => Promise.resolve({ what_to_do: "Later slice decides this." }) } },
  ])("does not surface $name as a health refusal", async ({ response }) => {
    const status = await getDaemonStatus(runningDeps(() => Promise.resolve(response)));
    expect(status.healthRefusal).toBeUndefined();
    expect(status.healthy).toBe(response.ok);
  });

  it("keeps human health-guard output unchanged when guidance is carried", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const previousExit = process.exitCode;
    try {
      const status = { state: "running" as const, healthy: false };
      expect(daemonStatusGuard(status)).toBe(false);
      const before = error.mock.calls.map((args) => String(args[0]));
      error.mockClear();
      expect(daemonStatusGuard({ ...status, healthRefusal: { error: "denied", what_to_do: "Connect." } })).toBe(false);
      expect(error.mock.calls.map((args) => String(args[0]))).toEqual(before);
      expect(process.exitCode).toBe(1);
    } finally { error.mockRestore(); process.exitCode = previousExit; }
  });
  it("healthy enriched body -> healthy:true, evidence attached, no reason", async () => {
    const evidence = { lagMeanMs: 3, lagP99Ms: 9, utilization: 0.2, lastTickAgeMs: 40, healthy: true };
    const status = await getDaemonStatus(
      runningDeps(async () => ({ ok: true, json: async () => ({ status: "ok", eventLoop: evidence }) })),
    );
    expect(status.state).toBe("running");
    expect(status.healthy).toBe(true);
    expect(status.reason).toBeUndefined();
    expect(status.eventLoop).toEqual(evidence);
  });

  it("starved loop that still answers healthz -> process-present/unhealthy with reason event-loop-starved + evidence", async () => {
    const evidence = { lagMeanMs: 900, lagP99Ms: 1200, utilization: 0.99, lastTickAgeMs: 1500, healthy: false };
    const status = await getDaemonStatus(
      runningDeps(async () => ({ ok: true, json: async () => ({ status: "ok", eventLoop: evidence }) })),
    );
    expect(status.state).toBe("running");
    expect(status.healthy).toBe(false);
    expect(status.reason).toBe("event-loop-starved");
    expect(status.eventLoop).toEqual(evidence);
    expect(status.pid).toBe(4242);
    expect(status.port).toBe(7433);
  });

  it("wedge: pid alive but healthz times out -> running (NOT stopped), unhealthy, reason unresponsive, pid+port present", async () => {
    const status = await getDaemonStatus(
      runningDeps(async () => { throw new Error("healthz probe timed out"); }),
    );
    expect(status.state).toBe("running");
    expect(status.healthy).toBe(false);
    expect(status.reason).toBe("unresponsive");
    expect(status.pid).toBe(4242);
    expect(status.port).toBe(7433);
  });

  it("monitor-less daemon (plain {status:ok}) -> healthy, no reason, no evidence", async () => {
    const status = await getDaemonStatus(
      runningDeps(async () => ({ ok: true, json: async () => ({ status: "ok" }) })),
    );
    expect(status.healthy).toBe(true);
    expect(status.reason).toBeUndefined();
    expect(status.eventLoop).toBeUndefined();
  });
});
