import { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { realDeps } from "../src/commands/daemon.js";
import { startDaemon, STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { must } from "./helpers/must.js";

interface ExecMockState {
  launchctl?: ((args: readonly string[] | undefined) => string) | undefined;
  ps?: ((args: readonly string[] | undefined) => string) | undefined;
}

const execMock: ExecMockState = {};
const fetchMock: { handler?: ((url: string, init?: RequestInit) => Promise<Response>) | undefined } = {};

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    execFileSync: (...args: Parameters<typeof real.execFileSync>) => {
      if (args[0] === "/bin/launchctl" && execMock.launchctl) {
        return execMock.launchctl(args[1]);
      }
      if (args[0] === "/bin/ps" && execMock.ps) {
        return execMock.ps(args[1]);
      }
      return real.execFileSync(...args);
    },
  };
});

vi.mock("../src/verified-home-fetch.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/verified-home-fetch.js")>();
  return {
    ...real,
    verifiedHomeFetch: (
      fallback?: typeof fetch,
      ownership?: Parameters<typeof real.verifiedHomeFetch>[1],
      policy?: Parameters<typeof real.verifiedHomeFetch>[2],
    ) => {
      if (fetchMock.handler) {
        const current = fetchMock.handler;
        return (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          return current(url, init);
        };
      }
      return real.verifiedHomeFetch(fallback, ownership, policy);
    },
  };
});

afterEach(() => {
  execMock.launchctl = undefined;
  execMock.ps = undefined;
  fetchMock.handler = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function delayedJsonResponse(delayMs: number, payload: unknown, init?: RequestInit): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      resolve(new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } }));
    }, delayMs);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    }, { once: true });
  });
}

function makeLaunchdFixture(port: number) {
  const home = mkdtempSync(join(tmpdir(), "openrig-3ctl-launchd-"));
  const db = join(home, "openrig.sqlite");
  writeFileSync(
    join(home, "launchd-supervisor.json"),
    JSON.stringify({
      schema: "openrig.launchd-supervisor/v1",
      home,
      options: { port, host: "127.0.0.1", db, skipKernelBoot: false },
    }),
    { mode: 0o600 },
  );
  const origPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  const errSpy = vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
  const writeDaemonState = (pid: number) => {
    writeFileSync(
      join(home, "daemon.json"),
      JSON.stringify({ pid, host: "127.0.0.1", port, db, startedAt: "2026-12-07T00:00:00.000Z" }),
      { mode: 0o600 },
    );
  };
  const cleanup = () => {
    if (origPlatform) Object.defineProperty(process, "platform", origPlatform);
    errSpy.mockRestore();
    rmSync(home, { recursive: true, force: true });
  };
  return { home, db, writeDaemonState, cleanup };
}

function makeFakeChild(pid: number): ChildProcess {
  const child = new ChildProcess();
  Object.defineProperty(child, "pid", { value: pid, configurable: true });
  Object.defineProperty(child, "exitCode", { value: null, writable: true, configurable: true });
  Object.defineProperty(child, "signalCode", { value: null, writable: true, configurable: true });
  child.unref = vi.fn();
  return child;
}

function makeStartOwnedDeps(overrides?: Partial<LifecycleDeps>) {
  const child = makeFakeChild(12345);
  let spawned = false;
  const written: Map<string, string> = new Map();
  const deps: LifecycleDeps = {
    acquireStartLock: () => ({ recordChild: vi.fn(), release: vi.fn() }),
    spawn: vi.fn(() => {
      spawned = true;
      return child;
    }),
    fetch: vi.fn(() => {
      if (!spawned) return Promise.reject(new Error("ECONNREFUSED"));
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ pid: 12345, bind: { mode: "explicit", hosts: ["127.0.0.1"], tailscaleDetected: false } }),
      });
    }),
    fetchListenerHealth: vi.fn(() => Promise.reject(new Error("unexpected listener health probe"))),
    isPortOccupied: vi.fn(() => Promise.resolve(false)),
    kill: vi.fn(() => {
      Object.defineProperty(child, "exitCode", { value: 0, writable: true, configurable: true });
      child.emit("exit", 0, "SIGTERM");
      return true;
    }),
    readFile: vi.fn((file: string) => written.get(file) ?? null),
    writeFile: vi.fn((file: string, content: string) => { written.set(file, content); }),
    removeFile: vi.fn((file: string) => { written.delete(file); }),
    exists: vi.fn((file: string) => written.has(file)),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    closeFile: vi.fn(),
    isProcessAlive: vi.fn(() => child.exitCode === null),
    ownDaemonEndpoint: () => ({ kind: "test", host: "127.0.0.1", port: 7433, url: "http://127.0.0.1:7433" }),
    ...overrides,
  };
  return { deps, child, written };
}

function stubProcessKill(alivePids: Set<number>) {
  const realKill = process.kill.bind(process);
  return vi.spyOn(process, "kill").mockImplementation((pid: number, signal?: string | number) => {
    if (signal === 0) {
      if (alivePids.has(pid)) return true;
      const err: NodeJS.ErrnoException = new Error(`kill ESRCH ${String(pid)}`);
      err.code = "ESRCH";
      throw err;
    }
    return realKill(pid, signal);
  });
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

function settle<T>(promise: Promise<T>, onReject?: () => void): Promise<Settled<T>> {
  return promise.then(
    (value): Settled<T> => ({ ok: true, value }),
    (error: unknown): Settled<T> => {
      onReject?.();
      return { ok: false, error };
    },
  );
}

describe("workspaces-3ctl — rig daemon start under load (launchd wait & startup health probes)", () => {
  it("launchd wait accepts a healthy descendant daemon published at 120s while supervisor stays alive", async () => {
    vi.useFakeTimers();
    const port = 17433;
    const supervisorPid = 91001;
    const daemonPid = 91002;
    const alivePids: Set<number> = new Set([supervisorPid]);
    stubProcessKill(alivePids);
    const fixture = makeLaunchdFixture(port);
    execMock.launchctl = (args) => (args?.[0] === "kickstart" ? `${String(supervisorPid)}\n` : "");
    execMock.ps = (args) => (args?.[3] === String(daemonPid) ? `${String(supervisorPid)}\n` : "1\n");
    fetchMock.handler = (_url, init) => delayedJsonResponse(10, { status: "ok", pid: daemonPid }, init);

    const publishTimer = setTimeout(() => {
      alivePids.add(daemonPid);
      fixture.writeDaemonState(daemonPid);
    }, 120_000);

    try {
      const { createNodeLaunchdStartRoute } = await import("../src/node-launchd-daemon.js");
      const startPromise = createNodeLaunchdStartRoute(fixture.home)({ port, host: "127.0.0.1", db: fixture.db });
      const settled = settle(startPromise);
      await vi.advanceTimersByTimeAsync(130_000);
      const outcome = await settled;
      expect(outcome.ok, outcome.ok ? undefined : String(outcome.error)).toBe(true);
      if (outcome.ok) {
        expect(outcome.value?.pid).toBe(daemonPid);
        expect(outcome.value?.port).toBe(port);
      }
    } finally {
      clearTimeout(publishTimer);
      fixture.cleanup();
    }
  });

  it("launchd wait fails fast when the supervisor exits early before publishing a daemon", async () => {
    vi.useFakeTimers();
    const port = 17434;
    const supervisorPid = 92001;
    const alivePids: Set<number> = new Set([supervisorPid]);
    stubProcessKill(alivePids);
    const fixture = makeLaunchdFixture(port);
    execMock.launchctl = (args) => (args?.[0] === "kickstart" ? `${String(supervisorPid)}\n` : "");
    execMock.ps = () => "1\n";

    const exitTimer = setTimeout(() => {
      alivePids.delete(supervisorPid);
    }, 500);

    try {
      const { createNodeLaunchdStartRoute } = await import("../src/node-launchd-daemon.js");
      const startAt = Date.now();
      const timing: { rejectedAt: number | null } = { rejectedAt: null };
      const startPromise = createNodeLaunchdStartRoute(fixture.home)({ port, host: "127.0.0.1", db: fixture.db });
      const settled = settle(startPromise, () => {
        timing.rejectedAt = Date.now() - startAt;
      });
      await vi.advanceTimersByTimeAsync(35_000);
      const outcome = await settled;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(String(outcome.error)).toContain("The launchd job did not publish a healthy daemon descended from its supervisor");
      }
      expect(timing.rejectedAt).not.toBeNull();
      if (timing.rejectedAt !== null) expect(timing.rejectedAt).toBeLessThan(2_000);
    } finally {
      clearTimeout(exitTimer);
      fixture.cleanup();
    }
  });

  it("launchd wait stays bounded at the monotonic startup ceiling (>= 180s, <= 210s) if the supervisor hangs alive", async () => {
    vi.useFakeTimers();
    const port = 17435;
    const supervisorPid = 93001;
    const alivePids: Set<number> = new Set([supervisorPid]);
    stubProcessKill(alivePids);
    const fixture = makeLaunchdFixture(port);
    execMock.launchctl = (args) => (args?.[0] === "kickstart" ? `${String(supervisorPid)}\n` : "");
    execMock.ps = () => "1\n";

    try {
      const { createNodeLaunchdStartRoute } = await import("../src/node-launchd-daemon.js");
      const startAt = Date.now();
      const timing: { rejectedAt: number | null } = { rejectedAt: null };
      const startPromise = createNodeLaunchdStartRoute(fixture.home)({ port, host: "127.0.0.1", db: fixture.db });
      const settled = settle(startPromise, () => {
        timing.rejectedAt = Date.now() - startAt;
      });
      await vi.advanceTimersByTimeAsync(220_000);
      const outcome = await settled;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(String(outcome.error)).toContain("The launchd job did not publish a healthy daemon descended from its supervisor");
      }
      expect(timing.rejectedAt).not.toBeNull();
      if (timing.rejectedAt !== null) {
        expect(timing.rejectedAt).toBeGreaterThanOrEqual(180_000);
        expect(timing.rejectedAt).toBeLessThanOrEqual(210_500);
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("launchd /healthz probe tolerates a 2800ms response under startup event-loop starvation", async () => {
    vi.useFakeTimers();
    const port = 17436;
    const supervisorPid = 94001;
    const daemonPid = 94002;
    const alivePids: Set<number> = new Set([supervisorPid, daemonPid]);
    stubProcessKill(alivePids);
    const fixture = makeLaunchdFixture(port);
    execMock.launchctl = (args) => {
      if (args?.[0] === "kickstart") {
        fixture.writeDaemonState(daemonPid);
        return `${String(supervisorPid)}\n`;
      }
      return "";
    };
    execMock.ps = (args) => (args?.[3] === String(daemonPid) ? `${String(supervisorPid)}\n` : "1\n");
    fetchMock.handler = (_url, init) => delayedJsonResponse(2_800, { status: "ok", pid: daemonPid }, init);

    try {
      const { createNodeLaunchdStartRoute } = await import("../src/node-launchd-daemon.js");
      const startPromise = createNodeLaunchdStartRoute(fixture.home)({ port, host: "127.0.0.1", db: fixture.db });
      const settled = settle(startPromise);
      await vi.advanceTimersByTimeAsync(220_000);
      const outcome = await settled;
      expect(outcome.ok, outcome.ok ? undefined : String(outcome.error)).toBe(true);
      if (outcome.ok) {
        expect(outcome.value?.pid).toBe(daemonPid);
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("startDaemon accepts a healthy child whose /healthz answers in 2800ms under startup load", async () => {
    vi.useFakeTimers();
    vi.stubEnv("OPENRIG_PORT", "7433");
    const { deps, written } = makeStartOwnedDeps({
      startupNow: () => Date.now(),
      fetchOwnedStartup: () =>
        new Promise((resolve) => {
          setTimeout(() => {
            resolve({
              ok: true,
              json: () => Promise.resolve({ pid: 12345, bind: { mode: "explicit", hosts: ["127.0.0.1"], tailscaleDetected: false } }),
            });
          }, 2_800);
        }),
    });

    const startPromise = startDaemon({ port: 7433, portExplicit: true, db: "test.sqlite" }, deps);
    const settled = settle(startPromise);
    await vi.advanceTimersByTimeAsync(200_000);
    const outcome = await settled;
    expect(outcome.ok, outcome.ok ? undefined : String(outcome.error)).toBe(true);
    if (outcome.ok) {
      expect(outcome.value.pid).toBe(12345);
      expect(written.has(STATE_FILE)).toBe(true);
      expect(deps.kill).not.toHaveBeenCalled();
    }
  });

  it("startDaemon listener adoption gate accepts a non-loopback listener answering /healthz in 2800ms under load", async () => {
    vi.useFakeTimers();
    vi.stubEnv("OPENRIG_PORT", "7433");
    const { deps, written } = makeStartOwnedDeps({
      startupNow: () => Date.now(),
      fetchOwnedStartup: () =>
        Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              pid: 12345,
              bind: { mode: "default", hosts: ["127.0.0.1", "100.64.1.2"], tailscaleDetected: true },
            }),
        }),
      fetchListenerHealth: () =>
        new Promise((resolve) => {
          setTimeout(() => { resolve({ ok: true }); }, 2_800);
        }),
    });

    const startPromise = startDaemon({ port: 7433, portExplicit: true, db: "test.sqlite" }, deps);
    const settled = settle(startPromise);
    await vi.advanceTimersByTimeAsync(200_000);
    const outcome = await settled;
    expect(outcome.ok, outcome.ok ? undefined : String(outcome.error)).toBe(true);
    if (outcome.ok) {
      expect(outcome.value.pid).toBe(12345);
      expect(written.has(STATE_FILE)).toBe(true);
      expect(deps.kill).not.toHaveBeenCalled();
    }
  });

  it("startDaemon clamps a hanging owned-start /healthz probe to the remaining STARTUP_CEILING_MS deadline", async () => {
    vi.useFakeTimers();
    vi.stubEnv("OPENRIG_PORT", "7433");
    const startedAt = Date.now();
    let settledAt: number | null = null;
    const { deps, written } = makeStartOwnedDeps({
      startupNow: () => Date.now(),
      fetchOwnedStartup: () => {
        const elapsed = Date.now() - startedAt;
        if (elapsed < 179_000) {
          return Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
        }
        // Started with ~1 s left before the 180 s ceiling: must be cut off at 180 s, not 184 s.
        return new Promise(() => { /* noop */ });
      },
    });

    const settled = settle(startDaemon({ port: 7433, portExplicit: true, db: "test.sqlite" }, deps)).then((r) => {
      settledAt = Date.now() - startedAt;
      return r;
    });
    // Advance just past the 180 s ceiling (well short of an unclamped 179 s + 5 s = 184 s probe).
    await vi.advanceTimersByTimeAsync(180_500);
    expect(must(settledAt, "owned-start probe settlement time (must be clamped to STARTUP_CEILING_MS)")).toBeLessThanOrEqual(180_250);
    const outcome = await settled;
    expect(outcome.ok).toBe(false);
    expect(written.has(STATE_FILE)).toBe(false);
  });

  it("realDeps().fetchOwnedStartup and fetchListenerHealth tolerate a 1800ms /healthz response and time out at 5000ms under fake timers", async () => {
    vi.useFakeTimers();
    const url = "http://127.0.0.1:17499/healthz";
    const slowFetch = (_input: string | URL | Request, init?: RequestInit) =>
      delayedJsonResponse(1_800, { status: "ok", pid: process.pid }, init);
    fetchMock.handler = (_u, init) => delayedJsonResponse(1_800, { status: "ok", pid: process.pid }, init);
    vi.spyOn(globalThis, "fetch").mockImplementation(slowFetch);

    const deps = realDeps();
    if (!deps.fetchOwnedStartup) throw new Error("expected realDeps().fetchOwnedStartup");
    const okBoth = Promise.all([deps.fetchOwnedStartup(url), deps.fetchListenerHealth(url)]);
    await vi.advanceTimersByTimeAsync(1_800);
    const [owned, listener] = await okBoth;
    expect(owned.ok).toBe(true);
    expect(listener.ok).toBe(true);

    // Exceeding the 5000ms startup probe timeout aborts promptly.
    fetchMock.handler = (_u, init) => delayedJsonResponse(6_000, { status: "ok", pid: process.pid }, init);
    vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) =>
      delayedJsonResponse(6_000, { status: "ok", pid: process.pid }, init),
    );
    const slowOwned = settle(deps.fetchOwnedStartup(url));
    const slowListener = settle(deps.fetchListenerHealth(url));
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await slowOwned).ok).toBe(false);
    expect((await slowListener).ok).toBe(false);
  });

  it("launchd wait still refuses a non-descendant PID or mismatched /healthz PID", async () => {
    vi.useFakeTimers();
    const port = 17437;
    const supervisorPid = 95001;
    const unrelatedPid = 95099;
    const alivePids: Set<number> = new Set([supervisorPid, unrelatedPid]);
    stubProcessKill(alivePids);
    const fixture = makeLaunchdFixture(port);
    execMock.launchctl = (args) => {
      if (args?.[0] === "kickstart") {
        fixture.writeDaemonState(unrelatedPid);
        return `${String(supervisorPid)}\n`;
      }
      return "";
    };
    execMock.ps = () => "1\n";
    fetchMock.handler = (_url, init) => delayedJsonResponse(10, { status: "ok", pid: unrelatedPid }, init);

    const exitTimer = setTimeout(() => {
      alivePids.delete(supervisorPid);
    }, 1_000);

    try {
      const { createNodeLaunchdStartRoute } = await import("../src/node-launchd-daemon.js");
      const startPromise = createNodeLaunchdStartRoute(fixture.home)({ port, host: "127.0.0.1", db: fixture.db });
      const settled = settle(startPromise);
      await vi.advanceTimersByTimeAsync(35_000);
      const outcome = await settled;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(String(outcome.error)).toContain("The launchd job did not publish a healthy daemon descended from its supervisor");
      }
    } finally {
      clearTimeout(exitTimer);
      fixture.cleanup();
    }
  });
});
