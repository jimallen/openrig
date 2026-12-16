import { describe, it, expect, vi } from "vitest";
import { stubChildProcess } from "./helpers/stub-child-process.js";
import { createServer } from "node:http";
import { hostLoad, loadScale } from "../../daemon/test/helpers/wait-timeout.js";
import { realDeps } from "../src/commands/daemon.js";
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
    spawn: vi.fn(() => stubChildProcess({ pid: 12345, unref: vi.fn() })),
    fetch: vi.fn(() => Promise.resolve({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn(() => null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn(() => false),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
    sleep: () => Promise.resolve(),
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
  it("returns an unhealthy status within the existing deadline when a 403 body never completes", async () => {
    let requests = 0;
    let markClosed: () => void = () => { /* noop */ };
    const closed: Promise<void> = new Promise((resolve) => { markClosed = resolve; });
    const server = createServer((_request, response) => {
      requests++;
      response.once("close", markClosed);
      response.writeHead(403, { "content-type": "application/json" });
      response.flushHeaders();
      response.write("{");
    });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a private TCP port");
    vi.stubEnv("OPENRIG_URL", "");
    vi.stubEnv("OPENRIG_PORT", String(address.port));
    vi.stubEnv("OPENRIG_HOST", "127.0.0.1");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deps = mockDeps({ fetch: realDeps().fetch });
      // workspaces-ikmp6: scale the overhead slack above STATUS_PROBE_DEADLINE_MS (5,000 ms) with host load.
      // An unscaled 5,500 ms race left only 394 ms of slack in g83 (5,106 ms at load 40.46); 5,000 + 1,500*scale
      // (6.5 s idle, up to 11 s at 4x load) still fails if the 5 s fetch deadline is dropped.
      const scale = loadScale(hostLoad());
      const raceGuardMs = 5_000 + Math.round(1_500 * scale);
      const result = await Promise.race([
        getDaemonStatus(deps).then((status) => ({ kind: "done" as const, status })),
        new Promise<{ kind: "late" }>((resolve) => { timer = setTimeout(() => { resolve({ kind: "late" }); }, raceGuardMs); }),
      ]);
      expect(result.kind).toBe("done");
      if (result.kind !== "done") throw new Error("The health body exceeded the deadline");
      expect(result.status).toMatchObject({ state: "running", healthy: false });
      expect(result.status.healthRefusal).toBeUndefined();
      expect(requests).toBe(1);
      let closeTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const closedInTime = await Promise.race([
          closed.then(() => true),
          new Promise<false>((resolve) => { closeTimer = setTimeout(() => { resolve(false); }, Math.round(500 * scale)); }),
        ]);
        expect(closedInTime).toBe(true);
      } finally { if (closeTimer) clearTimeout(closeTimer); }
    } finally {
      if (timer) clearTimeout(timer);
      vi.unstubAllEnvs();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => { resolve(); }));
    }
  }, 20_000);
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
  it.each(["explicit URL", "configured endpoint", "unknown PID", "alive PID"].flatMap((path) => [false, true].map((ok) => ({ path, ok })))) (
    "$path shares one deadline between headers and a stalled body (ok=$ok)", async ({ path, ok }) => {
      vi.useFakeTimers();
      vi.stubEnv("OPENRIG_URL", path === "explicit URL" ? "http://192.0.2.1:7555" : "");
      vi.stubEnv("OPENRIG_PORT", "7555");
      vi.stubEnv("OPENRIG_HOST", "127.0.0.1");
      const hasState = path === "unknown PID" || path === "alive PID";
      const cancel = vi.fn();
      const deps = mockDeps({
        exists: vi.fn((p: string) => hasState && p === STATE_FILE),
        readFile: vi.fn((p: string) => hasState && p === STATE_FILE ? JSON.stringify(RUNNING_STATE) : null),
        processLiveness: () => path === "unknown PID" ? "unknown" : "alive",
        fetch: () => new Promise((resolve) => setTimeout(() => { resolve({ ok, json: () => new Promise(() => { /* noop */ }), cancel }); }, 4000)),
      });
      try {
        let settled = false;
        const operation = getDaemonStatus(deps).then((status) => { settled = true; return status; });
        await vi.advanceTimersByTimeAsync(4999);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toBe(true);
        expect(await operation).toMatchObject({ state: "running", healthy: ok });
        expect(cancel).toHaveBeenCalledOnce();
      } finally { vi.unstubAllEnvs(); vi.useRealTimers(); }
    },
  );
  it.each([
    { name: "unguided response", response: { ok: false, json: () => Promise.resolve({ error: "unavailable" }) } },
    { name: "blank guidance", response: { ok: false, json: () => Promise.resolve({ what_to_do: "  " }) } },
    { name: "unreadable response", response: { ok: false, json: () => Promise.reject(new Error("invalid JSON")) } },
    { name: "no response body", response: { ok: false } },
  ])("does not surface $name as a health refusal", async ({ response }) => {
    const status = await getDaemonStatus(runningDeps(() => Promise.resolve(response)));
    expect(status.healthRefusal).toBeUndefined();
    expect(status.healthy).toBe(response.ok);
  });

  it("classifies a guided 200 response as a health refusal via healthzAnswerOf", async () => {
    const status = await getDaemonStatus(
      runningDeps(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ what_to_do: "  Connect to the tailnet.  " }) })),
    );
    expect(status.healthy).toBe(false);
    expect(status.healthRefusal).toEqual({ error: "HTTP 200", what_to_do: "Connect to the tailnet." });
  });

  it("prints guided /healthz refusal and hint in human health-guard output, keeping exitCode 1 (workspaces-0c8n)", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    const previousExit = process.exitCode;
    try {
      const status = { state: "running" as const, healthy: false };
      expect(daemonStatusGuard(status)).toBe(false);
      const unguided = error.mock.calls.map((args) => String(args[0]));
      expect(unguided.join("\n")).toContain("Daemon did not respond");
      error.mockClear();
      expect(daemonStatusGuard({ ...status, healthRefusal: { error: "denied", what_to_do: "Connect." } })).toBe(false);
      expect(error.mock.calls.map((args) => String(args[0]))).toEqual([
        "Daemon healthz refused: denied",
        "what to do: Connect.",
      ]);
      expect(process.exitCode).toBe(1);
    } finally { error.mockRestore(); process.exitCode = previousExit; }
  });
  it("healthy enriched body -> healthy:true, evidence attached, no reason", async () => {
    const evidence = { lagMeanMs: 3, lagP99Ms: 9, utilization: 0.2, lastTickAgeMs: 40, healthy: true };
    const status = await getDaemonStatus(
      runningDeps(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ status: "ok", eventLoop: evidence }) })),
    );
    expect(status.state).toBe("running");
    expect(status.healthy).toBe(true);
    expect(status.reason).toBeUndefined();
    expect(status.eventLoop).toEqual(evidence);
  });

  it("starved loop that still answers healthz -> process-present/unhealthy with reason event-loop-starved + evidence", async () => {
    const evidence = { lagMeanMs: 900, lagP99Ms: 1200, utilization: 0.99, lastTickAgeMs: 1500, healthy: false };
    const status = await getDaemonStatus(
      runningDeps(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ status: "ok", eventLoop: evidence }) })),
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
      runningDeps(() => Promise.reject(new Error("healthz probe timed out"))),
    );
    expect(status.state).toBe("running");
    expect(status.healthy).toBe(false);
    expect(status.reason).toBe("unresponsive");
    expect(status.pid).toBe(4242);
    expect(status.port).toBe(7433);
  });

  it("monitor-less daemon (plain {status:ok}) -> healthy, no reason, no evidence", async () => {
    const status = await getDaemonStatus(
      runningDeps(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ status: "ok" }) })),
    );
    expect(status.healthy).toBe(true);
    expect(status.reason).toBeUndefined();
    expect(status.eventLoop).toBeUndefined();
  });
});
