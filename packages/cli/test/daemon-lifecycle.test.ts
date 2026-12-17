import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { createServer } from "node:net";
import { daemonCommand, realDeps } from "../src/commands/daemon.js";
import { acquireDaemonStartLock } from "../src/daemon-start-lock.js";
import { createLaunchdStartRoute } from "../src/launchd-daemon-route.js";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { must } from "./helpers/must.js";
import { stubChildProcess } from "./helpers/stub-child-process.js";
import {
  startDaemon,
  stopDaemon,
  getDaemonStatus,
  readLogs,
  tailLogs,
  getDaemonPath,
  resolveDaemonPath,
  buildDaemonEnv,
  ensureWorkspaceScaffold,
  daemonNotRunningError,
  printDaemonNotRunning,
  STATE_FILE,
  LOG_FILE,
  OPENRIG_DIR,
  type LifecycleDeps,
  type StartOptions,
  type DaemonState,
} from "../src/daemon-lifecycle.js";
import { claimTestPort } from "../../daemon/test/helpers/test-ports.js";


// workspaces-o9o.181: these rows exercise the configured-daemon fallback. The hermetic fixture home is not the default
// home, and a non-default home never falls back to the built-in daemon address, so the port is configured explicitly here.
beforeEach(() => { vi.stubEnv("OPENRIG_PORT", "7433"); });
afterEach(() => { vi.unstubAllEnvs(); });

afterEach(() => vi.useRealTimers());

function cleanReceipt(pid: number): string {
  const now = new Date().toISOString();
  return JSON.stringify({ schema: "openrig.daemon-shutdown/v1", pid, startedAt: now, completedAt: now, outcome: "clean", phase: "complete", failures: [] });
}

/** The Error a promise rejects with; fails if it resolves or rejects with a non-Error. */
async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error("expected the promise to reject, but it resolved");
}

function neverFetch(): Promise<{ ok: boolean }> {
  return new Promise(() => { /* noop */ });
}

function startupHealth() {
  return { ok: true, json: () => Promise.resolve({ pid: 12345, bind: { mode: "explicit", hosts: ["127.0.0.1"], tailscaleDetected: false } }) };
}

function mockDeps(overrides?: Partial<LifecycleDeps>): LifecycleDeps {
  const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null as number | null, signalCode: null, unref: vi.fn() });
  return { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
    acquireStartLock: () => ({ recordChild: vi.fn(), release: vi.fn() }),
    spawn: vi.fn(() => stubChildProcess(child)),
    fetch: vi.fn(() => Promise.resolve({ ok: true })),
    isPortOccupied: vi.fn(() => Promise.resolve(false)),
    kill: vi.fn(() => { child.exitCode = 0; child.emit("exit", 0, "SIGTERM"); return true; }),
    readFile: vi.fn(() => null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn(() => false),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => child.exitCode === null),
    ...overrides,
  };
}

function startableDeps(overrides?: Partial<LifecycleDeps>): LifecycleDeps {
  let spawned = false;
  const deps = mockDeps(overrides);
  const spawn = deps.spawn;
  deps.spawn = vi.fn((...args: Parameters<LifecycleDeps["spawn"]>) => { spawned = true; return spawn(...args); });
  deps.fetch = overrides?.fetch ?? vi.fn(() => {
    if (!spawned) return Promise.reject(new Error("refused"));
    return Promise.resolve(startupHealth());
  });
  return deps;
}

function writtenState(deps: LifecycleDeps): DaemonState {
  const call = (deps.writeFile as ReturnType<typeof vi.fn>).mock.calls.find(
    (c: unknown[]) => (c[0] as string).endsWith("daemon.json")
  );
  if (!call) throw new Error("daemon.json was not written");
  return JSON.parse(call[1] as string) as DaemonState;
}

describe("Daemon Lifecycle", () => {
  // Test 1: start resolves absolute daemon path (not cwd-relative)
  it("getDaemonPath resolves absolute path ending with daemon", () => {
    const daemonPath = getDaemonPath();
    expect(path.isAbsolute(daemonPath)).toBe(true);
    expect(daemonPath).toMatch(/daemon$/);
  });

  // Test 2: start constructs exact spawn command with correct env/redirect
  it("start: constructs spawn with node, daemon entry, env, and log redirect", async () => {
    const deps = startableDeps();
    await startDaemon({ port: 7433, db: "openrig.sqlite" }, deps);

    const spawnMock = vi.mocked(deps.spawn);
    expect(spawnMock).toHaveBeenCalledOnce();

    const [cmd, args, opts] = must(spawnMock.mock.calls[0], "spawn call");
    expect(cmd).toBe(process.execPath);
    expect(args[0]).toContain("daemon");
    expect(args[0]).toContain("dist/index.js");
    expect(opts.env).toMatchObject({
      OPENRIG_PORT: "7433",
      OPENRIG_DB: path.resolve("openrig.sqlite"),
    });
    expect(opts.detached).toBe(true);
  });

  it("start: a supervised daemon remains a tracked child after the normal startup handshake", async () => {
    const unref = vi.fn();
    const childProcess = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null, signalCode: null, unref });
    const deps = startableDeps({ spawn: vi.fn(() => stubChildProcess(childProcess)) });
    const supervise = vi.fn();
    await startDaemon({ port: 7433, db: "openrig.sqlite", superviseChild: supervise }, deps);
    const spawnMock = vi.mocked(deps.spawn);
    const spawnResult = must(spawnMock.mock.results[0], "spawn result");
    expect(spawnResult.type).toBe("return");
    if (spawnResult.type !== "return") throw new Error("expected spawn to return");
    const child: ChildProcess = spawnResult.value;
    expect(must(spawnMock.mock.calls[0], "spawn call")[2].detached).toBe(false);
    expect(supervise).toHaveBeenCalledWith(child);
    expect(unref).not.toHaveBeenCalled();
    expect(writtenState(deps).pid).toBe(child.pid);
  });

  it("start: a loaded platform supervisor owns the start instead of a detached spawn", async () => {
    const state: DaemonState = { pid: 23456, port: 7433, host: "127.0.0.1", db: "openrig.sqlite", startedAt: "2026-11-28T00:00:00.000Z" };
    const route = vi.fn(() => Promise.resolve(state));
    const deps = startableDeps({ startViaSupervisor: route });
    await expect(startDaemon({ port: 7433, db: "openrig.sqlite" }, deps)).resolves.toEqual(state);
    expect(route).toHaveBeenCalledOnce();
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it("start: forwards dedicated environment bind intent to the supervisor", async () => {
    vi.stubEnv("OPENRIG_BIND_HOST", "0.0.0.0");
    const state: DaemonState = { pid: 23456, port: 7433, db: "openrig.sqlite", startedAt: "2026-11-28T00:00:00.000Z" };
    const route = vi.fn<(options: StartOptions) => Promise<DaemonState>>(() => Promise.resolve(state));
    const deps = startableDeps({ startViaSupervisor: route });
    await startDaemon({ port: 7433, db: "openrig.sqlite", host: "0.0.0.0", supervisorOverrides: {} }, deps);
    expect(route.mock.calls[0]?.[0].supervisorOverrides?.host).toBe("0.0.0.0");
  });

  it("start: refuses a loaded job when OPENRIG_BIND_HOST differs", async () => {
    vi.stubEnv("OPENRIG_BIND_HOST", "0.0.0.0");
    const kickstart = vi.fn(() => Promise.resolve(123));
    const db = path.resolve("openrig.sqlite");
    const route = createLaunchdStartRoute({
      platform: "darwin", home: OPENRIG_DIR,
      isLoaded: () => Promise.resolve(true),
      readJob: () => Promise.resolve({ schema: "openrig.launchd-supervisor/v1", home: OPENRIG_DIR, options: { port: 7433, host: "127.0.0.1", db, skipKernelBoot: false } }),
      reserve: () => ({ release: vi.fn() }), ensureNotRunning: () => Promise.resolve(), kickstart,
      waitForDaemon: () => Promise.reject(new Error("unexpected wait")), announce: vi.fn(),
    });
    const deps = startableDeps({ startViaSupervisor: route });
    await expect(startDaemon({ port: 7433, host: "0.0.0.0", db, supervisorOverrides: {} }, deps)).rejects.toThrow(/OPENRIG_BIND_HOST/);
    expect(kickstart).not.toHaveBeenCalled();
  });

  // workspaces-06u5: the default bind is this host's tailnet address, so a declared host never equals a job that records none; 127.0.0.1
  // is no longer the default host, and declaring it is refused like any other difference.
  describe("a job that records no host takes the default bind (workspaces-u1dw.1 F003, workspaces-06u5)", () => {
    const db = path.resolve("openrig.sqlite");
    function hostlessRoute() {
      const kickstart = vi.fn(() => Promise.resolve(123));
      const state: DaemonState = { pid: 23456, port: 7433, db, startedAt: "2026-11-28T00:00:00.000Z" };
      const route = createLaunchdStartRoute({
        platform: "darwin", home: OPENRIG_DIR,
        isLoaded: () => Promise.resolve(true),
        readJob: () => Promise.resolve({ schema: "openrig.launchd-supervisor/v1", home: OPENRIG_DIR, options: { port: 7433, db, skipKernelBoot: false } }),
        reserve: () => ({ release: vi.fn() }), ensureNotRunning: () => Promise.resolve(), kickstart,
        waitForDaemon: () => Promise.resolve(state), announce: vi.fn(),
      });
      return { kickstart, deps: startableDeps({ startViaSupervisor: route }) };
    }
    it("starts with no declared host", async () => {
      vi.stubEnv("OPENRIG_BIND_HOST", "");
      const { kickstart, deps } = hostlessRoute();
      await startDaemon({ port: 7433, db, supervisorOverrides: {} }, deps);
      expect(kickstart).toHaveBeenCalledOnce();
    });
    it("refuses OPENRIG_BIND_HOST=127.0.0.1, no longer the default host", async () => {
      vi.stubEnv("OPENRIG_BIND_HOST", "127.0.0.1");
      const { kickstart, deps } = hostlessRoute();
      await expect(startDaemon({ port: 7433, host: "127.0.0.1", db, supervisorOverrides: {} }, deps)).rejects.toThrow(/OPENRIG_BIND_HOST/);
      expect(kickstart).not.toHaveBeenCalled();
    });
    it("refuses --host 127.0.0.1, no longer the default host", async () => {
      vi.stubEnv("OPENRIG_BIND_HOST", "");
      const { kickstart, deps } = hostlessRoute();
      await expect(startDaemon({ port: 7433, host: "127.0.0.1", db, supervisorOverrides: { host: "127.0.0.1" } }, deps)).rejects.toThrow(/--host/);
      expect(kickstart).not.toHaveBeenCalled();
    });
    it("still refuses OPENRIG_BIND_HOST that differs from the default host", async () => {
      vi.stubEnv("OPENRIG_BIND_HOST", "0.0.0.0");
      const { kickstart, deps } = hostlessRoute();
      await expect(startDaemon({ port: 7433, host: "0.0.0.0", db, supervisorOverrides: {} }, deps)).rejects.toThrow(/OPENRIG_BIND_HOST/);
      expect(kickstart).not.toHaveBeenCalled();
    });
    it("still refuses --host that differs from the default host", async () => {
      vi.stubEnv("OPENRIG_BIND_HOST", "");
      const { kickstart, deps } = hostlessRoute();
      await expect(startDaemon({ port: 7433, host: "0.0.0.0", db, supervisorOverrides: { host: "0.0.0.0" } }, deps)).rejects.toThrow(/--host/);
      expect(kickstart).not.toHaveBeenCalled();
    });
  });

  it("start: explicit host flag takes precedence over the bind environment", async () => {
    vi.stubEnv("OPENRIG_BIND_HOST", "0.0.0.0");
    const state: DaemonState = { pid: 23456, port: 7433, db: "openrig.sqlite", startedAt: "2026-11-28T00:00:00.000Z" };
    const route = vi.fn<(options: StartOptions) => Promise<DaemonState>>(() => Promise.resolve(state));
    await startDaemon({ port: 7433, db: "openrig.sqlite", supervisorOverrides: { host: "127.0.0.1" } }, startableDeps({ startViaSupervisor: route }));
    expect(route.mock.calls[0]?.[0].supervisorOverrides?.host).toBe("127.0.0.1");
  });

  it("start: forwards valid port, database and kernel environment overrides", async () => {
    vi.stubEnv("OPENRIG_PORT", "8123");
    vi.stubEnv("OPENRIG_DB", "/private/overridden.sqlite");
    vi.stubEnv("OPENRIG_NO_KERNEL", "1");
    const state: DaemonState = { pid: 23456, port: 8123, db: "/private/overridden.sqlite", startedAt: "2026-11-28T00:00:00.000Z" };
    const route = vi.fn<(options: StartOptions) => Promise<DaemonState>>(() => Promise.resolve(state));
    await startDaemon({ port: 8123, db: "/private/overridden.sqlite" }, startableDeps({ startViaSupervisor: route }));
    expect(route.mock.calls[0]?.[0].supervisorOverrides).toMatchObject({ port: 8123, db: "/private/overridden.sqlite", skipKernelBoot: true });
  });

  it("start: does not turn a routing host or invalid port environment into overrides", async () => {
    vi.stubEnv("OPENRIG_HOST", "192.0.2.1");
    vi.stubEnv("OPENRIG_BIND_HOST", "");
    vi.stubEnv("OPENRIG_PORT", "7433invalid");
    const state: DaemonState = { pid: 23456, port: 7433, db: "openrig.sqlite", startedAt: "2026-11-28T00:00:00.000Z" };
    const route = vi.fn<(options: StartOptions) => Promise<DaemonState>>(() => Promise.resolve(state));
    await startDaemon({ port: 7433, db: "openrig.sqlite" }, startableDeps({ startViaSupervisor: route }));
    expect(route.mock.calls[0]?.[0].supervisorOverrides?.host).toBeUndefined();
    expect(route.mock.calls[0]?.[0].supervisorOverrides?.port).toBeUndefined();
  });

  it("start: an absent platform supervisor preserves the detached path", async () => {
    const route = vi.fn(() => Promise.resolve(null));
    const deps = startableDeps({ startViaSupervisor: route });
    await startDaemon({ port: 7433, db: "openrig.sqlite" }, deps);
    expect(route).toHaveBeenCalledOnce();
    expect(must(vi.mocked(deps.spawn).mock.calls[0], "spawn call")[2].detached).toBe(true);
  });

  it("start: does not detach when a previously loaded supervisor disappears", async () => {
    const deps = startableDeps({ startViaSupervisor: vi.fn(() => Promise.resolve(null)) });
    await expect(startDaemon({ port: 7433, db: "openrig.sqlite", requireSupervisor: true }, deps)).rejects.toThrow(/supervisor.*no longer loaded/i);
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it("start: the supervisor's own child start does not route back to itself", async () => {
    const route = vi.fn(() => Promise.reject(new Error("recursive route")));
    const deps = startableDeps({ startViaSupervisor: route });
    await startDaemon({ port: 7433, db: "openrig.sqlite", superviseChild: vi.fn() }, deps);
    expect(route).not.toHaveBeenCalled();
  });

  // OF-31: a daemon that inherits the caller's cwd dies for Codex launches the
  // day that directory is deleted. It is spawned from a directory that cannot vanish.
  it("start: spawns the daemon with an explicit cwd (home), never the caller's", async () => {
    const deps = startableDeps();
    await startDaemon({ port: 7433, db: "openrig.sqlite" }, deps);
    const [, , opts] = must(vi.mocked(deps.spawn).mock.calls[0], "spawn call");
    expect(opts.cwd).toBe(os.homedir());
  });

  it("start: initializes the canonical instance and configured workspace before spawning", async () => {
    const created: Set<string> = new Set();
    const written: Map<string, string> = new Map();
    const deps = startableDeps({
      exists: vi.fn((p: string) => created.has(p) || written.has(p)),
      mkdirp: vi.fn((p: string) => { created.add(p); }),
      writeFile: vi.fn((p: string, content: string) => { written.set(p, content); }),
    });
    await startDaemon({
      port: 7433,
      db: "openrig.sqlite",
      workspaceRoot: "/tmp/openrig-workspace",
      contextRoot: "/tmp/openrig-context",
      skillsRoot: "/tmp/openrig-skills",
      topologyRoot: "/tmp/openrig-topology",
    }, deps);

    for (const root of [
      path.join(OPENRIG_DIR, "state"),
      "/tmp/openrig-context",
      path.join("/tmp/openrig-context", "system"),
      "/tmp/openrig-skills",
      path.join(OPENRIG_DIR, "specs"),
      "/tmp/openrig-topology",
      path.join(OPENRIG_DIR, "plugins"),
      path.join(OPENRIG_DIR, "run"),
      path.join(OPENRIG_DIR, "logs"),
      path.join(OPENRIG_DIR, "transcripts"),
      path.join(OPENRIG_DIR, "backups"),
      path.join(OPENRIG_DIR, "secrets"),
    ]) {
      expect(created.has(root), root).toBe(true);
    }
    expect(written.get(path.join(OPENRIG_DIR, "config.json"))).toBe("{}\n");
    expect(created.has("/tmp/openrig-workspace")).toBe(true);
    expect(created.has(path.join("/tmp/openrig-workspace", "missions"))).toBe(true);
    expect(created.has(path.join("/tmp/openrig-workspace", "exhaust"))).toBe(true);
    expect(written.get(path.join("/tmp/openrig-workspace", "SPEC.md"))).toContain("intent: Organize this project's durable work");
    expect(written.get(path.join("/tmp/openrig-workspace", "project.yaml"))).toContain("schema: openrig.project/v0alpha1");
    expect(written.get(path.join("/tmp/openrig-workspace", "workspace.yaml"))).toContain("schema: openrig.workspace/v0alpha1");
    expect(written.get(path.join("/tmp/openrig-workspace", ".gitignore"))).toContain("/exhaust/");
  });

  it("start: refuses an exact user-owned type conflict before any write or spawn", async () => {
    const conflict = "/tmp/openrig-context";
    const deps = startableDeps({
      pathKind: vi.fn((candidate: string) => candidate === conflict ? "file" : "missing"),
    });

    await expect(startDaemon({ contextRoot: conflict }, deps)).rejects.toThrow(
      `${conflict}: expected directory, found file`,
    );
    expect(deps.mkdirp).not.toHaveBeenCalled();
    expect(deps.writeFile).not.toHaveBeenCalled();
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  // workspaces-o9o.36: `rig daemon start` writes the layout before the daemon runs, so it refuses first too.
  it("start: refuses an OpenRig home that is the user's home or above it before any write or spawn", async () => {
    // verify-sec round 3: the real start lock, which would create, write and unlink daemon-start.lock in the home, is never taken.
    const alias = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "o9o36-alias-")), "home");
    fs.symlinkSync(OPENRIG_DIR, alias);
    for (const userHome of [OPENRIG_DIR, path.join(OPENRIG_DIR, "jim"), alias]) {
      vi.stubEnv("HOME", userHome);
      try {
        const acquireStartLock = vi.fn(() => acquireDaemonStartLock(OPENRIG_DIR));
        const deps = startableDeps({ acquireStartLock });
        // workspaces-o9o.181: an explicit port, so the start reaches the home check this row is about (a home with no port
        // of its own is refused even earlier, also before any write; home-daemon-paths.test.ts pins that).
        await expect(startDaemon({ port: 7433, portExplicit: true, db: "openrig.sqlite" }, deps)).rejects.toThrow(
          `${OPENRIG_DIR}: expected instance-home, found user-home`,
        );
        expect(acquireStartLock).not.toHaveBeenCalled();
        expect(deps.mkdirp).not.toHaveBeenCalled();
        expect(deps.writeFile).not.toHaveBeenCalled();
        expect(deps.spawn).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    }
    fs.rmSync(path.dirname(alias), { recursive: true, force: true });
  });

  // workspaces-o9o.36 (verify-sec re-review): `rig daemon start` writes the layout before the daemon runs, so it opens a home its owner
  // cannot enter (0600) to 0700 first, as the daemon does. Real filesystem for the layout, in the fixture home; only spawn and healthz are fakes.
  it("start: a 0600 OpenRig home is opened to 0700 before the start lock and the layout are written into it, on the real filesystem, before the daemon is spawned", async () => {
    const real = realDeps();
    const before = new Set(fs.readdirSync(OPENRIG_DIR));
    fs.chmodSync(OPENRIG_DIR, 0o600);
    try {
      // verify-sec round 3: the real start lock too, which writes daemon-start.lock into the home before the layout.
      const deps = startableDeps({ exists: real.exists, mkdirp: real.mkdirp, writeFile: real.writeFile, pathKind: real.pathKind,
        acquireStartLock: () => acquireDaemonStartLock(OPENRIG_DIR) });
      await startDaemon({ port: 7433, db: "openrig.sqlite" }, deps);
      expect(fs.statSync(OPENRIG_DIR).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(OPENRIG_DIR, "state")).isDirectory()).toBe(true);
      // The layout the CLI wrote is secured after it is written, as the daemon does (no group/other bits under the home).
      expect(fs.statSync(path.join(OPENRIG_DIR, "state")).mode & 0o777).toBe(0o700);
      expect(deps.spawn).toHaveBeenCalledTimes(1);
    } finally {
      fs.chmodSync(OPENRIG_DIR, 0o700);
      for (const name of fs.readdirSync(OPENRIG_DIR)) if (!before.has(name)) fs.rmSync(path.join(OPENRIG_DIR, name), { recursive: true, force: true });
    }
  });

  // Test 3: start waits for healthz, writes daemon.json with pid+port+db+startedAt
  it.each([false, true])("start: records absolute launch roots for supervised=%s", async (supervised) => {
    const deps = startableDeps();
    const cwd = process.cwd();
    const state = await startDaemon({ port: 8000, db: "db/data.sqlite", transcriptsPath: "logs/tx",
      ...(supervised ? { superviseChild: () => { /* noop */ } } : {}) }, deps);
    expect(state).toMatchObject({ launchCwd: cwd, resolvedDb: path.resolve(cwd, "db/data.sqlite"), transcriptsRoot: path.resolve(cwd, "logs/tx") });
    expect(writtenState(deps)).toMatchObject({ launchCwd: cwd, resolvedDb: path.resolve(cwd, "db/data.sqlite"), transcriptsRoot: path.resolve(cwd, "logs/tx") });
  });

  it("start: writes daemon.json with pid, port, db, startedAt after healthz", async () => {
    const deps = startableDeps();
    const result = await startDaemon({ port: 8000, db: "test.sqlite" }, deps);

    expect(result.pid).toBe(12345);
    expect(result.port).toBe(8000);
    expect(result.db).toBe("test.sqlite");
    expect(result.startedAt).toBeDefined();

    const state = writtenState(deps);
    expect(state.pid).toBe(12345);
    expect(state.port).toBe(8000);
    expect(state.db).toBe("test.sqlite");
    expect(state.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("start waits beyond the old 80 polls for its live child to become healthy", async () => {
    let polls = 0;
    let now = 0;
    const fetchOwnedStartup = vi.fn(() => Promise.resolve(++polls <= 80 ? { ok: false } : startupHealth()));
    const deps = startableDeps({ fetchOwnedStartup, startupNow: () => now, sleep: (ms) => { now += ms; return Promise.resolve(); } });
    const state = await startDaemon({ port: 8000, db: "test.sqlite" }, deps);
    expect(state.pid).toBe(12345);
    expect(polls).toBeGreaterThan(80);
    expect(now).toBe(20_000);
    expect(deps.kill).not.toHaveBeenCalled();
    expect(writtenState(deps).pid).toBe(12345);
  });

  it("start stops at the 180 second ceiling and cleans up only its own child", async () => {
    let now = 0;
    const deps = startableDeps({
      startupNow: () => now,
      sleep: (ms) => { now += ms; return Promise.resolve(); },
      fetchOwnedStartup: () => Promise.resolve({ ok: false }),
    });
    await expect(startDaemon({ port: 8000, db: "test.sqlite" }, deps)).rejects.toThrow(/failed to start/i);
    expect(now).toBe(180_000);
    expect(deps.kill).toHaveBeenCalledTimes(1);
    expect(deps.kill).toHaveBeenCalledWith(12345, "SIGTERM");
    expect(vi.mocked(deps.writeFile).mock.calls.some(([file]) => file === STATE_FILE)).toBe(false);
  });

  it("keeps URL userinfo echoed by the last startup probe out of the failure", async () => {
    let now = 0;
    const raw = "https://alice:synthetic-secret-e9nvl@host.invalid:7433/healthz";
    const deps = startableDeps({
      startupNow: () => now,
      sleep: (ms) => { now += ms; return Promise.resolve(); },
      fetchOwnedStartup: () => Promise.reject(new Error(`probe failed at ${raw}`)),
    });
    const failure = await rejectionOf(startDaemon({ port: 8000, db: "test.sqlite" }, deps));
    expect(failure.message).toContain("Last probe:");
    expect(failure.message).not.toContain("synthetic-secret-e9nvl");
  });
  it("keeps userinfo out of the startup health URL diagnostic", async () => {
    let now = 0;
    const host = "alice-synthetic-secret-e9nvl@host.invalid";
    const deps = startableDeps({
      ownDaemonEndpoint: () => ({ kind: "test", host, port: 8000, url: `http://${host}:8000` }),
      startupNow: () => now,
      sleep: (ms) => { now += ms; return Promise.resolve(); },
      fetchOwnedStartup: () => Promise.reject(new Error("unavailable")),
    });
    const failure = await rejectionOf(startDaemon({ port: 8000, db: "test.sqlite" }, deps));
    expect(failure.message).toContain("healthz at http://host.invalid:8000/healthz");
    expect(failure.message).not.toContain("synthetic-secret-e9nvl");
  });

  it("start counts probe time in the same ceiling and does not publish late health", async () => {
    let now = 0;
    const deps = startableDeps({
      startupNow: () => now,
      fetchOwnedStartup: () => { now += 180_000; return Promise.resolve(startupHealth()); },
      sleep: (ms) => { now += ms; return Promise.resolve(); },
    });
    await expect(startDaemon({ port: 8000, db: "test.sqlite" }, deps)).rejects.toThrow(/failed to start/i);
    expect(now).toBe(180_000);
    expect(vi.mocked(deps.writeFile).mock.calls.some(([file]) => file === STATE_FILE)).toBe(false);
    expect(deps.kill).toHaveBeenCalledWith(12345, "SIGTERM");
  });

  it("start proves the child on loopback and checks the tailnet listener anonymously before publishing state", async () => {
    const fetchOwnedStartup = vi.fn((url: string) => Promise.resolve({ ok: url.length > 0, json: () => Promise.resolve({ pid: 12345, bind: { mode: "default", hosts: ["127.0.0.1", "100.64.1.2"], tailscaleDetected: true } }) }));
    const fetchListenerHealth = vi.fn(() => Promise.resolve({ ok: true }));
    const deps = startableDeps({ fetch: vi.fn(() => Promise.reject(new Error("not yet running"))), sleep: () => Promise.resolve(), fetchOwnedStartup, fetchListenerHealth });
    const result = await startDaemon({ port: 8000, db: "test.sqlite" }, deps);
    expect(result.pid).toBe(12345);
    expect(fetchOwnedStartup.mock.calls.map(([url]) => url)).toEqual(["http://127.0.0.1:8000/healthz", "http://127.0.0.1:8000/healthz"]);
    expect(fetchListenerHealth).toHaveBeenCalledWith("http://100.64.1.2:8000/healthz");
  });

  it("the real tailnet listener probe sends no bearer and follows no redirects", async () => {
    const fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      expect(input).toBe("http://100.64.1.2:8000/healthz");
      expect(init?.headers).toBeUndefined();
      expect(init?.redirect).toBe("manual");
      return Promise.resolve(new Response('{"status":"ok"}', { status: 200 }));
    });
    vi.stubGlobal("fetch", fetch);
    try {
      expect(await realDeps().fetchListenerHealth("http://100.64.1.2:8000/healthz")).toEqual({ ok: true });
      expect(fetch).toHaveBeenCalledOnce();
    } finally { vi.unstubAllGlobals(); }
  });

  it("explains which listener proves the child identity in daemon start help", () => {
    const start = must(daemonCommand().commands.find((command) => command.name() === "start"), "daemon start command");
    let output = "";
    start.configureOutput({ writeOut: (chunk) => { output += chunk; } });
    start.outputHelp();
    expect(output).toContain("verifies the spawned child PID over loopback when available");
  });

  // Test 4: start already running -> error
  it("start: already running -> throws error", async () => {
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify({ pid: 99, port: 7433, db: "x.db", startedAt: "2026-01-01T00:00:00Z" });
        return null;
      }),
      isProcessAlive: vi.fn(() => true),
    });

    await expect(startDaemon({}, deps)).rejects.toThrow(/already running/i);
  });

  it("start: recovered running daemon without daemon.json -> throws instead of spawning duplicate", async () => {
    const deps = mockDeps({
      exists: vi.fn(() => false),
      fetch: vi.fn((url: string) => {
        expect(url).toBe("http://127.0.0.1:7433/healthz");
        return Promise.resolve({ ok: true });
      }),
    });

    await expect(startDaemon({}, deps)).rejects.toThrow(/already running/i);
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it("start: no state and a hanging initial probe still starts and verifies its own child", async () => {
    vi.useFakeTimers();
    const deps = startableDeps({ fetch: vi.fn().mockImplementationOnce(neverFetch).mockResolvedValue(startupHealth()) });
    const pending = startDaemon({ port: 7433 }, deps).catch((error: unknown) => error);
    await vi.runAllTimersAsync();

    expect(await pending).toMatchObject({ pid: 12345, port: 7433 });
    expect(deps.spawn).toHaveBeenCalledOnce();
    expect(deps.fetch).toHaveBeenCalledTimes(3); // initial probe, child identity, listener
    expect(writtenState(deps).pid).toBe(12345);
    expect(deps.kill).not.toHaveBeenCalled();
  });

  it("start: a timed-out no-state probe on an occupied port refuses before any initialization", async () => {
    vi.useFakeTimers();
    const deps = mockDeps({ fetch: vi.fn(neverFetch), isPortOccupied: vi.fn(() => Promise.resolve(true)) });
    // workspaces-06u5: the probe goes where the daemon will listen; this suite's home takes the loopback test listener.
    const pending = rejectionOf(startDaemon({ port: 17433 }, deps));
    await vi.runAllTimersAsync();
    expect((await pending).message).toMatch(/EADDRINUSE.*port 17433/);
    expect((await pending).message).toContain("--port <unused-port>");
    expect(deps.isPortOccupied).toHaveBeenCalledWith("127.0.0.1", 17433);
    expect(deps.spawn).not.toHaveBeenCalled();
    expect(deps.mkdirp).not.toHaveBeenCalled();
    expect(deps.writeFile).not.toHaveBeenCalled();
    expect(deps.openForAppend).not.toHaveBeenCalled();
    expect(deps.kill).not.toHaveBeenCalled();
  });

  it("start: an immediate connection refusal does not bind-probe the port", async () => {
    const deps = startableDeps();
    await startDaemon({}, deps);
    expect(deps.isPortOccupied).not.toHaveBeenCalled();
    expect(deps.spawn).toHaveBeenCalledOnce();
  });

  it.each(["", "2026-12-12T08:00:00.000Z "])("start: a child refused its database names the reason with log prefix %j", async (prefix) => {
    vi.useFakeTimers();
    const child = Object.assign(new EventEmitter(), { pid: 12346, exitCode: null as number | null, signalCode: null, unref: vi.fn() });
    const reason = "OpenRig daemon not started: the database /x/openrig.sqlite is not this daemon's to open, because another OpenRig process holds its ownership lock /x/openrig.sqlite.owner (waited 10 s). Stop the daemon that uses this database, or point OPENRIG_DB at another file, then start again.";
    const deps = mockDeps({
      fetch: vi.fn().mockRejectedValue(new Error("refused")),
      fileSize: vi.fn(() => 0),
      readFileFrom: vi.fn(() => `file:///x/dist/index.js:59\n    throw new Error(...)\n          ^\n\n${prefix}Error: ${reason}\n    at claimDaemonDatabase (file:///x)\n`),
      spawn: vi.fn(() => {
        setTimeout(() => { child.exitCode = 1; child.emit("exit", 1, null); }, 1);
        return stubChildProcess(child);
      }),
    });
    const pending = rejectionOf(startDaemon({}, deps));
    await vi.runAllTimersAsync();
    const message = (await pending).message;
    expect(message).toBe(`Daemon child 12346 exited before startup completed (code 1, signal none). ${reason} See ${LOG_FILE} for details.`);
  });

  it.each(["", "2026-12-12T08:00:00.000Z "])("start: reads this launch's log bytes with prefix %j", async (prefix) => {
    vi.useFakeTimers();
    const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null as number | null, signalCode: null, unref: vi.fn() });
    const deps = mockDeps({
      fetch: vi.fn().mockRejectedValue(new Error("refused")),
      fileSize: vi.fn(() => 1_000_000),
      readFile: vi.fn((p: string) => { if (p === LOG_FILE) throw new Error("whole log read"); return null; }),
      readFileFrom: vi.fn(() => `${prefix}Error: listen EADDRINUSE\n`),
      spawn: vi.fn(() => {
        setTimeout(() => { child.exitCode = 1; child.emit("exit", 1, null); }, 1);
        return stubChildProcess(child);
      }),
    });
    const pending = rejectionOf(startDaemon({}, deps));
    await vi.runAllTimersAsync();
    expect((await pending).message).toContain("EADDRINUSE");
    expect(deps.fileSize).toHaveBeenCalledWith(LOG_FILE);
    expect(deps.readFileFrom).toHaveBeenCalledWith(LOG_FILE, 1_000_000);
  });

  it("start: a bind failure after a hanging initial probe reports the occupied port without publishing state", async () => {
    vi.useFakeTimers();
    let log = "Earlier daemon log\n";
    const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null as number | null, signalCode: null, unref: vi.fn() });
    const deps = mockDeps({
      fetch: vi.fn(neverFetch),
      readFile: vi.fn((p: string) => p === LOG_FILE ? log : null),
      spawn: vi.fn(() => {
        setTimeout(() => {
          log += "Error: listen EADDRINUSE: address already in use 127.0.0.1:7433\n";
          child.exitCode = 1;
          child.emit("exit", 1, null);
        }, 1);
        return stubChildProcess(child);
      }),
    });
    const pending = rejectionOf(startDaemon({ port: 7433 }, deps));
    await vi.runAllTimersAsync();
    const error = await pending;

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/EADDRINUSE.*port 7433/);
    expect(error.message).toContain("--port <unused-port>");
    expect(deps.writeFile).not.toHaveBeenCalledWith(STATE_FILE, expect.anything());
    expect(deps.kill).not.toHaveBeenCalled();
  });

  it("start: an old bind error is not attributed to a new child's unrelated exit", async () => {
    vi.useFakeTimers();
    const child = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null as number | null, signalCode: null, unref: vi.fn() });
    const deps = mockDeps({
      fetch: vi.fn().mockRejectedValue(new Error("refused")),
      readFile: vi.fn((p: string) => p === LOG_FILE ? "Old error: EADDRINUSE\n" : null),
      spawn: vi.fn(() => {
        setTimeout(() => { child.exitCode = 1; child.emit("exit", 1, null); }, 1);
        return stubChildProcess(child);
      }),
    });
    const pending = rejectionOf(startDaemon({}, deps));
    await vi.runAllTimersAsync();
    const error = await pending;

    expect(error.message).toMatch(/exited before startup completed/);
    expect(error.message).not.toContain("EADDRINUSE");
    expect(error.message).toContain(LOG_FILE);
  });

  it("start: a real held loopback port prevents spawning after the no-state timeout", async () => {
    const listener = createServer();
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(0, "127.0.0.1", resolve);
    });
    try {
      const port = (listener.address() as { port: number }).port;
      const deps = startableDeps({
        fetch: vi.fn().mockImplementationOnce(neverFetch).mockResolvedValue(startupHealth()),
        isPortOccupied: realDeps().isPortOccupied,
      });
      await expect(startDaemon({ port }, deps)).rejects.toThrow(/EADDRINUSE/);
      expect(deps.spawn).not.toHaveBeenCalled();
      expect(deps.mkdirp).not.toHaveBeenCalled();
      expect(deps.writeFile).not.toHaveBeenCalled();
      expect(listener.listening).toBe(true);
    } finally {
      await new Promise<void>((resolve, reject) => listener.close((error) => { if (error) reject(error); else resolve(); }));
    }
  });

  it("exclusive bind releases a free port and treats other bind failures as indeterminate", async () => {
    const deps = realDeps();
    const isPortOccupied = must(deps.isPortOccupied, "realDeps.isPortOccupied");
    const listener = createServer();
    const port = await claimTestPort();   // free, and claimed so no other test process binds it meanwhile (workspaces-o9o.81)
    expect(await isPortOccupied("127.0.0.1", port)).toBe(false);
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(port, "127.0.0.1", resolve);
    });
    await new Promise<void>((resolve) => listener.close(() => { resolve(); }));
    expect(await isPortOccupied("203.0.113.1", port)).toBe(false); // EADDRNOTAVAIL
    expect(await isPortOccupied("127.0.0.1", -1)).toBe(false); // synchronous bind error
  });

  it("production log reads use a byte offset, preserve old-error absence and handle truncation", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-start-log-"));
    const log = path.join(root, "daemon.log");
    const deps = realDeps();
    const fileSize = must(deps.fileSize, "realDeps.fileSize");
    const readFileFrom = must(deps.readFileFrom, "realDeps.readFileFrom");
    try {
      fs.writeFileSync(log, "Older 🐢 EADDRINUSE\n".repeat(10_000));
      const offset = fileSize(log);
      expect(offset).toBe(fs.statSync(log).size);
      expect(readFileFrom(log, offset)).toBe("");
      const appended = "New 🐢 unrelated failure\n";
      fs.appendFileSync(log, appended);
      const read = vi.spyOn(fs, "readSync");
      try {
        expect(readFileFrom(log, offset)).toBe(appended);
        expect(read).toHaveBeenCalledWith(expect.any(Number), expect.any(Buffer), 0, Buffer.byteLength(appended), offset);
      } finally { read.mockRestore(); }
      fs.writeFileSync(log, "New EADDRINUSE\n");
      expect(readFileFrom(log, offset)).toBe("New EADDRINUSE\n");
      expect(fileSize(path.join(root, "absent"))).toBe(0);
      expect(readFileFrom(path.join(root, "absent"), 0)).toBeNull();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  // Test 5: stop reads pid from daemon.json, sends SIGTERM, removes daemon.json
  it("stop: reads pid, sends SIGTERM, removes daemon.json", async () => {
    const state: DaemonState = { pid: 555, port: 7433, db: "openrig.sqlite", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(state);
        return p.endsWith("daemon-shutdown.json") ? cleanReceipt(555) : null;
      }),
      fetch: vi.fn().mockResolvedValueOnce({ ok: true }).mockRejectedValue(new Error("refused")),
      isProcessAlive: vi.fn()
        .mockReturnValueOnce(true)   // first check: alive
        .mockReturnValueOnce(false), // after kill: dead
    });

    await stopDaemon(deps);

    expect(deps.kill).toHaveBeenCalledWith(555, "SIGTERM");
    expect(deps.removeFile).toHaveBeenCalledWith(STATE_FILE);
  });

  // Test 6: stop not running -> clean message (no throw)
  it("stop: not running -> does not throw", async () => {
    const deps = mockDeps({
      exists: vi.fn(() => false),
      fetch: vi.fn(() => Promise.reject(new Error("refused"))),
    });

    // Should not throw
    await expect(stopDaemon(deps)).resolves.toBe("no-target");
  });

  it("stop: recovered running daemon without daemon.json -> throws honest error", async () => {
    const deps = mockDeps({
      exists: vi.fn(() => false),
      fetch: vi.fn((url: string) => {
        expect(url).toBe("http://127.0.0.1:7433/healthz");
        return Promise.resolve({ ok: true });
      }),
    });

    await expect(stopDaemon(deps)).rejects.toThrow(/state is missing|cannot stop safely/i);
    expect(deps.kill).not.toHaveBeenCalled();
  });

  // Test 7: status reads port from daemon.json, reports running with port
  it("status: running daemon (pid alive + healthz ok) -> { state: 'running', port, pid }", async () => {
    const state: DaemonState = { pid: 777, port: 9000, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(state);
        return null;
      }),
      isProcessAlive: vi.fn(() => true),
      fetch: vi.fn(() => Promise.resolve({ ok: true })),
    });

    const status = await getDaemonStatus(deps);
    expect(status.state).toBe("running");
    expect(status.port).toBe(9000);
    expect(status.pid).toBe(777);
    // Must have checked healthz
    expect(deps.fetch).toHaveBeenCalledWith("http://127.0.0.1:9000/healthz");
  });

  // Test 8: status stopped (no daemon.json) -> reports stopped
  it("status: no daemon.json -> { state: 'stopped' }", async () => {
    const deps = mockDeps({
      exists: vi.fn(() => false),
      fetch: vi.fn(() => Promise.reject(new Error("refused"))),
    });

    const status = await getDaemonStatus(deps);
    expect(status.state).toBe("stopped");
  });

  // OPR.0.4.2.1 — the daemon-status probe must settle a transient /healthz failure across the
  // post-restart listener bind window (bounded retry) and report the ACTUAL /healthz answer,
  // not a false 'down'/'unhealthy'. Repro (RED) + regression guards (must not mask a genuine down).
  it("OPR.0.4.2.1 status: pid alive, probe fails once then /healthz answers -> running + healthy (bind window settles)", async () => {
    const state: DaemonState = { pid: 777, port: 9000, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    let calls = 0;
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(state) : null)),
      isProcessAlive: vi.fn(() => true),
      sleep: () => Promise.resolve(),
      fetch: vi.fn(() => {
        calls++;
        if (calls === 1) return Promise.reject(new Error("connect ECONNREFUSED")); // listener not yet accepting
        return Promise.resolve({ ok: true });
      }),
    });
    const status = await getDaemonStatus(deps);
    expect(status.state).toBe("running");
    expect(status.healthy).toBe(true); // settled to the real answer, not a transient false-negative
    expect((deps.fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(2); // retried
  });

  it("OPR.0.4.2.1 status: no daemon.json, probe fails once then /healthz answers -> running, not stopped", async () => {
    let calls = 0;
    const deps = mockDeps({
      exists: vi.fn(() => false),
      sleep: () => Promise.resolve(),
      fetch: vi.fn(() => { calls++; if (calls === 1) return Promise.reject(new Error("ECONNREFUSED")); return Promise.resolve({ ok: true }); }),
    });
    const status = await getDaemonStatus(deps);
    expect(status.state).toBe("running"); // NOT a false "stopped"
  });

  it("OPR.0.4.2.1 regression: genuine down (probe always fails, no state) -> stopped after HARD-BOUNDED retries", async () => {
    let calls = 0;
    const deps = mockDeps({
      exists: vi.fn(() => false),
      sleep: () => Promise.resolve(),
      fetch: vi.fn(() => { calls++; return Promise.reject(new Error("ECONNREFUSED")); }),
    });
    const status = await getDaemonStatus(deps);
    expect(status.state).toBe("stopped"); // bounded budget expires -> honestly stopped, never masked
    expect(calls).toBeLessThanOrEqual(8); // hard cap — no unbounded hammering / hang
  });

  it("OPR.0.4.2.1 regression: pid alive but healthz never answers -> running + healthy:false (no false healthy)", async () => {
    const state: DaemonState = { pid: 777, port: 9000, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(state) : null)),
      isProcessAlive: vi.fn(() => true),
      sleep: () => Promise.resolve(),
      fetch: vi.fn(() => Promise.reject(new Error("refused"))),
    });
    const status = await getDaemonStatus(deps);
    expect(status.state).toBe("running"); // pid alive
    expect(status.healthy).toBe(false); // never answered -> honestly unhealthy, not falsely healthy
  });

  it("status: no daemon.json but configured healthz responds -> running without pid", async () => {
    const savedPort = process.env["OPENRIG_PORT"];
    const savedHost = process.env["OPENRIG_HOST"];
    process.env["OPENRIG_PORT"] = "7555";
    process.env["OPENRIG_HOST"] = "127.0.0.1";
    try {
      const deps = mockDeps({
        exists: vi.fn(() => false),
        fetch: vi.fn((url: string) => {
          expect(url).toBe("http://127.0.0.1:7555/healthz");
          return Promise.resolve({ ok: true });
        }),
      });

      const status = await getDaemonStatus(deps);
      expect(status).toEqual({
        state: "running",
        host: "127.0.0.1",
        port: 7555,
        healthy: true,
      });
    } finally {
      if (savedPort === undefined) delete process.env["OPENRIG_PORT"];
      else process.env["OPENRIG_PORT"] = savedPort;
      if (savedHost === undefined) delete process.env["OPENRIG_HOST"];
      else process.env["OPENRIG_HOST"] = savedHost;
    }
  });

  // A status read must preserve target identity when its shutdown is unverified.
  it("status: stale with no shutdown receipt -> preserves unverified target", async () => {
    const state: DaemonState = { pid: 888, port: 7433, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(state);
        return null;
      }),
      isProcessAlive: vi.fn(() => false),
    });

    const status = await getDaemonStatus(deps);
    expect(status.state).toBe("stale");
    expect(deps.removeFile).not.toHaveBeenCalled();
  });

  // Test 10: start --port flag stored in daemon.json and forwarded to env
  it("start: custom port stored in daemon.json and forwarded to spawn env", async () => {
    const deps = startableDeps();
    await startDaemon({ port: 9999 }, deps);

    const state = writtenState(deps);
    expect(state.port).toBe(9999);

    const spawnMock = vi.mocked(deps.spawn);
    const env = must(spawnMock.mock.calls[0], "spawn call")[2].env;
    expect(env["OPENRIG_PORT"]).toBe("9999");
  });

  // Test 11: start invoked from different cwd -> still resolves correct daemon path
  it("getDaemonPath is stable regardless of cwd", () => {
    const path1 = getDaemonPath();
    // Simulate different cwd by just proving the path is absolute and based on import.meta
    // (cwd doesn't affect path.resolve from import.meta.dirname)
    expect(path.isAbsolute(path1)).toBe(true);
    expect(path1).toContain("daemon");
  });

  // Test 12: logs reads daemon.log content
  it.each(["", "2026-12-12T08:00:00.000Z "])("readLogs: preserves daemon.log content with prefix %j", (prefix) => {
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === LOG_FILE),
      readFile: vi.fn((p: string) => {
        if (p === LOG_FILE) return `${prefix}line1\n${prefix}line2\n`;
        return null;
      }),
    });

    const content = readLogs(deps);
    expect(content).toBe(`${prefix}line1\n${prefix}line2\n`);
  });

  it.each(["", "2026-12-12T08:00:00.000Z "])("daemon logs prints unchanged content with prefix %j", async (prefix) => {
    const deps = mockDeps({ exists: vi.fn((p: string) => p === LOG_FILE), readFile: vi.fn(() => `${prefix}line\n`) });
    const { Command } = await import("commander");
    const program = new Command();
    program.addCommand(daemonCommand(deps));
    const output = vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    try {
      await program.parseAsync(["node", "rig", "daemon", "logs"]);
      expect(output).toHaveBeenCalledWith(`${prefix}line\n`);
    } finally { output.mockRestore(); }
  });

  // Test 13: logs no log file -> returns null
  it("readLogs: no log file -> returns null", () => {
    const deps = mockDeps({
      exists: vi.fn(() => false),
    });

    const content = readLogs(deps);
    expect(content).toBeNull();
  });

  // Test 14: CLI delegation: daemon status command uses injected deps
  it("daemonCommand(deps) status calls getDaemonStatus with injected deps", async () => {
    const { daemonCommand } = await import("../src/commands/daemon.js");
    const { Command } = await import("commander");

    const deps = mockDeps({
      exists: vi.fn(() => false), // no daemon.json + no healthy daemon -> stopped
      fetch: vi.fn(() => Promise.reject(new Error("refused"))),
    });

    const program = new Command();
    program.addCommand(daemonCommand(deps));

    // Capture console output
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => logs.push(args.join(" "));

    try {
      await program.parseAsync(["node", "rig", "daemon", "status"]);
    } finally {
      console.log = origLog;
    }

    // deps.exists was called (proving delegation happened through injected deps)
    expect(deps.exists).toHaveBeenCalled();
    // Output should reflect stopped status
    expect(logs.join("\n")).toMatch(/stopped/i);
  });

  it("daemonCommand status omits pid when daemon is recovered without state", async () => {
    const savedPort = process.env["OPENRIG_PORT"];
    const savedHost = process.env["OPENRIG_HOST"];
    process.env["OPENRIG_PORT"] = "7555";
    process.env["OPENRIG_HOST"] = "127.0.0.1";
    try {
      const { daemonCommand } = await import("../src/commands/daemon.js");
      const { Command } = await import("commander");
      const deps = mockDeps({
        exists: vi.fn(() => false),
        fetch: vi.fn(() => Promise.resolve({ ok: true })),
      });

      const program = new Command();
      program.addCommand(daemonCommand(deps));

      const logs: string[] = [];
      const origLog = console.log;
      console.log = (...args: unknown[]) => logs.push(args.join(" "));

      try {
        await program.parseAsync(["node", "rig", "daemon", "status"]);
      } finally {
        console.log = origLog;
      }

      const output = logs.join("\n");
      expect(output).toContain("Daemon running on port 7555");
      expect(output).not.toContain("pid undefined");
    } finally {
      if (savedPort === undefined) delete process.env["OPENRIG_PORT"];
      else process.env["OPENRIG_PORT"] = savedPort;
      if (savedHost === undefined) delete process.env["OPENRIG_HOST"];
      else process.env["OPENRIG_HOST"] = savedHost;
    }
  });

  it("daemonCommand stop surfaces missing-state recovery error instead of claiming success", async () => {
    const { daemonCommand } = await import("../src/commands/daemon.js");
    const { Command } = await import("commander");
    const deps = mockDeps({
      exists: vi.fn(() => false),
      fetch: vi.fn(() => Promise.resolve({ ok: true })),
    });

    const program = new Command();
    program.addCommand(daemonCommand(deps));

    const logs: string[] = [];
    const origErr = console.error;
    const savedExitCode = process.exitCode;
    process.exitCode = undefined;
    console.error = (...args: unknown[]) => logs.push(args.join(" "));

    try {
      await program.parseAsync(["node", "rig", "daemon", "stop"]);
    } finally {
      console.error = origErr;
    }

    expect(logs.join("\n")).toMatch(/state is missing|cannot stop safely/i);
    expect(process.exitCode).toBe(1);
    process.exitCode = savedExitCode;
  });

  it("S4b RED: daemon stop refuses success when the addressed OPENRIG_URL listener is still up", async () => {
    const { daemonCommand } = await import("../src/commands/daemon.js");
    const { Command } = await import("commander");
    const savedUrl = process.env["OPENRIG_URL"];
    const savedExitCode = process.exitCode;
    process.env["OPENRIG_URL"] = "http://127.0.0.1:7555";
    process.exitCode = undefined;
    const state: DaemonState = { pid: 555, port: 7433, db: "openrig.sqlite", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => p === STATE_FILE ? JSON.stringify(state) : null),
      isProcessAlive: vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false),
      fetch: vi.fn(() => Promise.resolve({ ok: true })),
    });
    const program = new Command();
    program.addCommand(daemonCommand(deps));
    const out: string[] = [];
    const err: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...args: unknown[]) => out.push(args.join(" "));
    console.error = (...args: unknown[]) => err.push(args.join(" "));
    try {
      await program.parseAsync(["node", "rig", "daemon", "stop"]);
      expect(process.exitCode).toBe(1);
      expect(out.join("\n")).not.toContain("Daemon stopped");
      expect(err.join("\n")).toContain("http://127.0.0.1:7555");
      expect(err.join("\n")).toMatch(/healthz|health check/i);
      expect(err.join("\n")).toMatch(/does not match.*no signal sent/i);
      expect(deps.kill).not.toHaveBeenCalled();
    } finally {
      console.log = origLog;
      console.error = origErr;
      process.exitCode = savedExitCode;
      if (savedUrl === undefined) delete process.env["OPENRIG_URL"];
      else process.env["OPENRIG_URL"] = savedUrl;
    }
  });

  it("S4b RED: a daemon that ignores SIGTERM reports the target, health check, and still-listening effect", async () => {
    vi.useFakeTimers();
    const { daemonCommand } = await import("../src/commands/daemon.js");
    const { Command } = await import("commander");
    const savedUrl = process.env["OPENRIG_URL"];
    const savedExitCode = process.exitCode;
    process.env["OPENRIG_URL"] = "http://127.0.0.1:7555";
    process.exitCode = undefined;
    const state: DaemonState = { pid: 555, port: 7555, db: "openrig.sqlite", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => p === STATE_FILE ? JSON.stringify(state) : null),
      isProcessAlive: vi.fn(() => true),
      fetch: vi.fn(() => Promise.resolve({ ok: true })),
    });
    const program = new Command();
    program.addCommand(daemonCommand(deps));
    const out: string[] = [];
    const err: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...args: unknown[]) => out.push(args.join(" "));
    console.error = (...args: unknown[]) => err.push(args.join(" "));
    try {
      const stop = program.parseAsync(["node", "rig", "daemon", "stop"]);
      await vi.runAllTimersAsync();
      await stop;
      expect(process.exitCode).toBe(1);
      expect(out.join("\n")).not.toContain("Daemon stopped");
      expect(err.join("\n")).toContain("http://127.0.0.1:7555");
      expect(err.join("\n")).toMatch(/healthz|health check/i);
      expect(err.join("\n")).toMatch(/still listening/i);
    } finally {
      console.log = origLog;
      console.error = origErr;
      vi.useRealTimers();
      process.exitCode = savedExitCode;
      if (savedUrl === undefined) delete process.env["OPENRIG_URL"];
      else process.env["OPENRIG_URL"] = savedUrl;
    }
  });

  it("S4b RED: daemon stop prints success only after the addressed target verifies down", async () => {
    const { daemonCommand } = await import("../src/commands/daemon.js");
    const { Command } = await import("commander");
    const savedUrl = process.env["OPENRIG_URL"];
    const savedExitCode = process.exitCode;
    process.env["OPENRIG_URL"] = "http://127.0.0.1:7555";
    process.exitCode = undefined;
    const state: DaemonState = { pid: 555, port: 7555, db: "openrig.sqlite", startedAt: "2026-01-01T00:00:00Z" };
    const fetch = vi.fn()
      .mockResolvedValueOnce({ ok: true })
      .mockRejectedValue(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => p === STATE_FILE ? JSON.stringify(state) : p.endsWith("daemon-shutdown.json") ? cleanReceipt(555) : null),
      isProcessAlive: vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false),
      fetch,
    });
    const program = new Command();
    program.addCommand(daemonCommand(deps));
    const out: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => out.push(args.join(" "));
    try {
      await program.parseAsync(["node", "rig", "daemon", "stop"]);
      expect(process.exitCode).toBeUndefined();
      expect(out.join("\n")).toContain("Daemon stopped");
      expect(fetch.mock.calls.length).toBeGreaterThan(1);
      expect(fetch).toHaveBeenLastCalledWith("http://127.0.0.1:7555/healthz");
    } finally {
      console.log = origLog;
      process.exitCode = savedExitCode;
      if (savedUrl === undefined) delete process.env["OPENRIG_URL"];
      else process.env["OPENRIG_URL"] = savedUrl;
    }
  });

  // Test 15: start creates ~/.openrig directory if missing
  it("start: creates OPENRIG_DIR if missing", async () => {
    const deps = startableDeps();
    await startDaemon({ port: 7433 }, deps);

    expect(deps.mkdirp).toHaveBeenCalledWith(OPENRIG_DIR);
  });

  // Test 16: logs --follow passes follow flag to tailLogs
  it("tailLogs: called with follow=true invokes follow behavior", () => {
    const spawnFn = vi.fn<LifecycleDeps["spawn"]>(() => stubChildProcess({ pid: 1, unref: vi.fn(), on: vi.fn() }));
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === LOG_FILE),
      spawn: spawnFn,
    });

    tailLogs(deps, { follow: true });

    // Should spawn tail -f on the log file
    expect(spawnFn).toHaveBeenCalledOnce();
    const [cmd, args, opts] = must(spawnFn.mock.calls[0], "tail spawn call");
    expect(cmd).toBe("tail");
    expect(args).toContain("-f");
    expect(args).toContain(LOG_FILE);
    // OF-31: LifecycleDeps.spawn requires a cwd; tail gets a stable one too.
    expect(opts.cwd).toBe(os.homedir());
  });

  // Test 17: pid alive + healthz failure -> running with healthy=false, daemon.json preserved
  it("status: pid alive but healthz fails -> running, healthy=false, state preserved", async () => {
    const state: DaemonState = { pid: 999, port: 7433, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(state);
        return null;
      }),
      isProcessAlive: vi.fn(() => true),
      fetch: vi.fn(() => Promise.reject(new Error("connection refused"))),
    });

    const status = await getDaemonStatus(deps);
    expect(status.state).toBe("running");
    expect(status.healthy).toBe(false);
    expect(status.pid).toBe(999);
    expect(status.port).toBe(7433);
    // daemon.json must NOT be deleted — stop still needs the pid
    expect(deps.removeFile).not.toHaveBeenCalled();
  });

  it("status: hanging healthz probe resolves boundedly as unhealthy instead of hanging forever", async () => {
    vi.useFakeTimers();
    const state: DaemonState = { pid: 999, port: 7433, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(state);
        return null;
      }),
      isProcessAlive: vi.fn(() => true),
      fetch: vi.fn(() => neverFetch()),
    });

    const statusPromise = getDaemonStatus(deps);
    await vi.runAllTimersAsync();
    const status = await statusPromise;

    expect(status.state).toBe("running");
    expect(status.healthy).toBe(false);
    vi.useRealTimers();
  });

  // Test 18: stop with process that won't die -> throws, daemon.json preserved
  it("stop: process survives SIGTERM -> throws, daemon.json NOT removed", async () => {
    const state: DaemonState = { pid: 111, port: 7433, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(state);
        return null;
      }),
      isProcessAlive: vi.fn(() => true), // never dies
    });

    await expect(stopDaemon(deps)).rejects.toThrow(/did not exit/i);
    expect(deps.kill).toHaveBeenCalledWith(111, "SIGTERM");
    // daemon.json must NOT be deleted — process is still running
    expect(deps.removeFile).not.toHaveBeenCalled();
  });

  // Test 19: start with stale PID (pid alive but healthz fails) -> allows start (PID reuse safety)
  it("start: stale PID (alive but not rig) -> proceeds to start new daemon", async () => {
    const state: DaemonState = { pid: 999, port: 7433, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    let fetchCount = 0;
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(state);
        return null;
      }),
      isProcessAlive: vi.fn(() => true),
      // First fetch (verify existing PID): fails -> stale PID
      // Subsequent fetches (healthz poll for new daemon): succeed
      fetch: vi.fn(() => {
        fetchCount++;
        if (fetchCount === 1) return Promise.reject(new Error("connection refused"));
        return Promise.resolve(startupHealth());
      }),
    });

    const result = await startDaemon({ port: 7433 }, deps);
    expect(result.pid).toBe(12345); // new daemon spawned
  });

  it("start: hanging healthz probe on existing pid throws unresponsive error instead of spawning a second daemon", async () => {
    vi.useFakeTimers();
    const state: DaemonState = { pid: 999, port: 7433, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(state);
        return null;
      }),
      isProcessAlive: vi.fn(() => true),
      fetch: vi.fn(() => neverFetch()),
    });

    const startPromise = rejectionOf(startDaemon({ port: 7433 }, deps));
    await vi.runAllTimersAsync();
    const error = await startPromise;

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/unresponsive/i);
    expect(deps.spawn).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  // A reused PID must receive no signal and must not erase unresolved stop identity.
  it("stop: stale PID (alive but not rig) -> preserves state, does not kill", async () => {
    const state: DaemonState = { pid: 999, port: 7433, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(state);
        return null;
      }),
      isProcessAlive: vi.fn(() => true),
      fetch: vi.fn(() => Promise.reject(new Error("connection refused"))),
    });

    await expect(stopDaemon(deps)).rejects.toThrow(/identity is not confirmed/);
    expect(deps.kill).not.toHaveBeenCalled();
    expect(deps.removeFile).not.toHaveBeenCalled();
  });

  it("stop: hanging healthz probe still issues SIGTERM and reports the unavailable final probe", async () => {
    vi.useFakeTimers();
    const state: DaemonState = { pid: 999, port: 7433, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(state);
        return null;
      }),
      isProcessAlive: vi.fn()
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(false),
      fetch: vi.fn(() => neverFetch()),
    });

    const stopPromise = expect(stopDaemon(deps)).rejects.toThrow(/unverified.*listener unavailable/i);
    await vi.runAllTimersAsync();
    await stopPromise;

    expect(deps.kill).toHaveBeenCalledWith(999, "SIGTERM");
    expect(deps.removeFile).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  // Test 21: malformed daemon.json -> treated as stopped, no crash
  it("malformed daemon.json -> getDaemonStatus returns stopped", async () => {
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return "NOT VALID JSON {{{";
        return null;
      }),
      fetch: vi.fn(() => Promise.reject(new Error("refused"))),
    });

    const status = await getDaemonStatus(deps);
    expect(status.state).toBe("stopped");
  });

  // Test 22: malformed daemon.json -> startDaemon proceeds (treats as no state)
  it("malformed daemon.json -> startDaemon proceeds normally", async () => {
    const deps = startableDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return "GARBAGE";
        return null;
      }),
    });

    const result = await startDaemon({ port: 7433 }, deps);
    expect(result.pid).toBe(12345);
  });

  // Test 23: start with unhealthy rig daemon (healthz responds non-ok) -> blocks start
  it("start: unhealthy rig daemon (healthz responds) -> throws already running", async () => {
    const state: DaemonState = { pid: 999, port: 7433, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(state);
        return null;
      }),
      isProcessAlive: vi.fn(() => true),
      // healthz responds (even if not ok) → port is ours → rig
      fetch: vi.fn(() => Promise.resolve({ ok: false })),
    });

    await expect(startDaemon({ port: 7433 }, deps)).rejects.toThrow(/already running/i);
  });

  // Test 24: stop with unhealthy rig daemon -> still sends SIGTERM (it's our process)
  it("stop: unhealthy rig daemon -> sends SIGTERM", async () => {
    const state: DaemonState = { pid: 999, port: 7433, db: "x.db", startedAt: "2026-01-01T00:00:00Z" };
    const deps = mockDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => {
        if (p === STATE_FILE) return JSON.stringify(state);
        return p.endsWith("daemon-shutdown.json") ? cleanReceipt(999) : null;
      }),
      isProcessAlive: vi.fn()
        .mockReturnValueOnce(true)  // checkPid: alive
        .mockReturnValueOnce(false), // after kill: dead
      // healthz responds (non-ok) → still rig
      fetch: vi.fn().mockResolvedValueOnce({ ok: false }).mockRejectedValue(new Error("refused")),
    });

    await stopDaemon(deps);
    expect(deps.kill).toHaveBeenCalledWith(999, "SIGTERM");
    expect(deps.removeFile).toHaveBeenCalledWith(STATE_FILE);
  });

  // Test 25: start spawns process.execPath, not bare "node"
  it("start: spawns process.execPath as the Node binary", async () => {
    const deps = startableDeps();
    await startDaemon({ port: 7433, db: "openrig.sqlite" }, deps);

    const spawnMock = vi.mocked(deps.spawn);
    const [cmd] = must(spawnMock.mock.calls[0], "spawn call");
    expect(cmd).toBe(process.execPath);
  });

  it.each(["", "2026-12-12T08:00:00.000Z "])("start: surfaces native module mismatch with prefix %j", async (prefix) => {
    vi.useFakeTimers();
    const deps = mockDeps({
      fetch: vi.fn(() => Promise.reject(new Error("connection refused"))),
      readFile: vi.fn((p: string) => {
        if (p === LOG_FILE) {
          return [
            "Error: The module '/tmp/better_sqlite3.node'",
            "was compiled against a different Node.js version using",
            "NODE_MODULE_VERSION 127. This version of Node.js requires",
            "NODE_MODULE_VERSION 141. Please try re-compiling or re-installing",
            "the module (for instance, using `npm rebuild` or `npm install`).",
            "code: 'ERR_DLOPEN_FAILED'",
          ].map((line) => `${prefix}${line}`).join("\n");
        }
        return null;
      }),
    });

    const startPromise = rejectionOf(startDaemon({ port: 7433 }, deps));
    await vi.runAllTimersAsync();
    const error = await startPromise;

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/better-sqlite3|native module|node/i);
    expect(error.message).toContain(process.version);
    expect(error.message).toContain(process.execPath);
    expect(error.message).not.toContain("2026-12-12T08:00:00.000Z");
    vi.useRealTimers();
  });

  it.each(["", "2026-12-12T08:00:00.000Z "])("start: surfaces the recent daemon log line with prefix %j", async (prefix) => {
    vi.useFakeTimers();
    const deps = mockDeps({
      fetch: vi.fn(() => Promise.reject(new Error("connection refused"))),
      readFile: vi.fn((p: string) => {
        if (p === LOG_FILE) {
          return [
            "Booting daemon...",
            "Error: SQLite schema migration failed: disk full",
          ].map((line) => `${prefix}${line}`).join("\n");
        }
        return null;
      }),
    });

    const startPromise = rejectionOf(startDaemon({ port: 7433 }, deps));
    await vi.runAllTimersAsync();
    const error = await startPromise;

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/disk full/i);
    expect(error.message).toContain("Recent daemon log: Error: SQLite schema migration failed: disk full");
    expect(error.message).not.toContain("2026-12-12T08:00:00.000Z");
    vi.useRealTimers();
  });

  // Test 26: OPENRIG_URL set → getDaemonStatus bypasses daemon.json
  it("status: OPENRIG_URL set → probes URL directly, ignores daemon.json", async () => {
    const prev = process.env["OPENRIG_URL"];
    process.env["OPENRIG_URL"] = "http://127.0.0.1:7455";
    try {
      const deps = mockDeps({
        exists: vi.fn(() => false),
        readFile: vi.fn(() => null),
        fetch: vi.fn(() => Promise.resolve({ ok: true })),
      });

      const status = await getDaemonStatus(deps);
      expect(status.state).toBe("running");
      expect(status.port).toBe(7455);
      expect(status.healthy).toBe(true);
      // daemon.json was never read
      expect(deps.readFile).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env["OPENRIG_URL"];
      else process.env["OPENRIG_URL"] = prev;
    }
  });

  // Test 27: OPENRIG_URL set but unreachable → stopped
  it("status: OPENRIG_URL set but unreachable → stopped", async () => {
    const prev = process.env["OPENRIG_URL"];
    process.env["OPENRIG_URL"] = "http://127.0.0.1:9999";
    try {
      const deps = mockDeps({
        exists: vi.fn(() => false),
        readFile: vi.fn(() => null),
        fetch: vi.fn(() => Promise.reject(new Error("connection refused"))),
      });

      const status = await getDaemonStatus(deps);
      expect(status.state).toBe("stopped");
    } finally {
      if (prev === undefined) delete process.env["OPENRIG_URL"];
      else process.env["OPENRIG_URL"] = prev;
    }
  });

  it("createIsProcessAlive treats zombie processes as dead", async () => {
    const { createIsProcessAlive } = await import("../src/commands/daemon.js");
    const isAlive = createIsProcessAlive({
      signalCheck: () => true,
      readProcessState: () => "Z",
    });

    expect(isAlive(123)).toBe(false);
  });

  it("createIsProcessAlive keeps non-zombie processes alive", async () => {
    const { createIsProcessAlive } = await import("../src/commands/daemon.js");
    const isAlive = createIsProcessAlive({
      signalCheck: () => true,
      readProcessState: () => "S",
    });

    expect(isAlive(123)).toBe(true);
  });

  it("readProcessState reads the ps state column on POSIX", async () => {
    const { readProcessState } = await import("../src/commands/daemon.js");
    const calls: { file: string; args: string[] }[] = [];
    const state = readProcessState(123, "linux", (file, args) => {
      calls.push({ file, args });
      return "S\n";
    });

    expect(state).toBe("S\n");
    expect(calls).toEqual([{ file: "ps", args: ["-o", "state=", "-p", "123"] }]);
  });

  it("readProcessState bounds ps with a finite timeout, so a hung ps cannot hold the CLI open (o9o.67)", async () => {
    const { readProcessState } = await import("../src/commands/daemon.js");
    let options: { timeout?: number; killSignal?: string } | undefined;
    readProcessState(123, "linux", (_file, _args, opts) => { options = opts; return "S\n"; });
    expect(options?.timeout).toBeGreaterThan(0);
    expect(options?.timeout).toBeLessThanOrEqual(10_000);
    expect(options?.killSignal).toBe("SIGKILL");
  });

  it("readProcessState returns null on POSIX when ps fails", async () => {
    const { readProcessState } = await import("../src/commands/daemon.js");
    const state = readProcessState(123, "darwin", () => {
      throw new Error("no such process");
    });

    expect(state).toBeNull();
  });

  it("readProcessState does not shell out to ps on Windows", async () => {
    const { readProcessState, createIsProcessAlive } = await import("../src/commands/daemon.js");
    const run = () => {
      throw new Error("ps must not run on win32");
    };

    expect(readProcessState(123, "win32", run)).toBe("R");
    const isAlive = createIsProcessAlive({
      signalCheck: () => true,
      readProcessState: (pid) => readProcessState(pid, "win32", run),
    });
    expect(isAlive(123)).toBe(true);
  });
});

describe("resolveDaemonPath", () => {
  // QA BLOCKING qitem-20260518054224 — the resolver previously preferred
  // the bundled (vendored) copy, so monorepo dev workflows ran a stale
  // packaged daemon when packages/cli/daemon hadn't been re-assembled
  // via scripts/build-package.sh. After the fix the resolver prefers
  // the monorepo source (packages/daemon) when present, ensuring
  // `node packages/cli/dist/bin-wrapper.js daemon start` always
  // launches the daemon source-of-truth in development.

  it("returns monorepo source path when packages/daemon/dist/index.js exists (DEV — both paths present)", () => {
    // Simulates a monorepo checkout: BOTH paths have dist/index.js
    // (vendored bundle assembled via scripts/build-package.sh + source
    // daemon built via @openrig/daemon). The resolver picks source.
    const exists = (p: string) => p.endsWith("daemon/dist/index.js");
    const result = resolveDaemonPath("/repo/packages/cli/dist", exists);
    expect(result).toBe(path.resolve("/repo/packages/cli/dist", "../../daemon"));
  });

  it("falls back to bundled path when only ../daemon/dist exists (NPM-INSTALL — single path)", () => {
    // Simulates `npm install -g @openrig/cli` layout:
    //   node_modules/@openrig/cli/{dist,daemon,ui}
    // Only ../daemon (sibling to cli/dist) exists; ../../daemon doesn't.
    const exists = (p: string) => {
      // monorepo path absent; bundled present
      if (p === path.resolve("/install/cli/dist", "../../daemon", "dist/index.js")) return false;
      if (p === path.resolve("/install/cli/dist", "../daemon", "dist/index.js")) return true;
      return false;
    };
    const result = resolveDaemonPath("/install/cli/dist", exists);
    expect(result).toBe(path.resolve("/install/cli/dist", "../daemon"));
  });

  it("returns the monorepo path even when nothing exists, so callers can surface a clear error", () => {
    const exists = () => false;
    const result = resolveDaemonPath("/repo/packages/cli/dist", exists);
    expect(result).toBe(path.resolve("/repo/packages/cli/dist", "../../daemon"));
  });
});

describe("startDaemon env sanitization", () => {
  it("startDaemon preserves the Codex config root while excluding transient CODEX runtime/session vars", async () => {
    // Pollute process.env temporarily
    const saved: Record<string, string | undefined> = {};
    const pollutants: Record<string, string> = {
      GHOSTTY_BIN_DIR: "/bad",
      TERM_PROGRAM: "ghostty",
      CMUX_WORKSPACE: "workspace:1",
      CMUX_PANEL_ID: "panel:7",
      CMUX_BUNDLED_CLI_PATH: "/Applications/cmux.app/Contents/Resources/bin/cmux",
      CODEX_HOME: "/Users/tester/.codex-custom",
      CODEX_CI: "1",
      CODEX_THREAD_ID: "thread-123",
      COMMAND_MODE: "unix2003",
      __CFBundleIdentifier: "com.test",
    };
    expect(Object.keys(pollutants).sort()).toEqual(["CMUX_BUNDLED_CLI_PATH", "CMUX_PANEL_ID", "CMUX_WORKSPACE", "CODEX_CI", "CODEX_HOME", "CODEX_THREAD_ID", "COMMAND_MODE", "GHOSTTY_BIN_DIR", "TERM_PROGRAM", "__CFBundleIdentifier"]);
    for (const [k, v] of Object.entries(pollutants)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }

    try {
      const deps = startableDeps();
      await startDaemon({ port: 7433, db: "/tmp/test.db" }, deps);

      const spawnCall = must(vi.mocked(deps.spawn).mock.calls[0], "spawn call");
      const spawnEnv = spawnCall[2].env;

      // Scrubbed vars must NOT be in spawn env
      expect(spawnEnv["GHOSTTY_BIN_DIR"]).toBeUndefined();
      expect(spawnEnv["TERM_PROGRAM"]).toBeUndefined();
      expect(spawnEnv["CMUX_WORKSPACE"]).toBeUndefined();
      expect(spawnEnv["CODEX_CI"]).toBeUndefined();
      expect(spawnEnv["CODEX_THREAD_ID"]).toBeUndefined();
      expect(spawnEnv["COMMAND_MODE"]).toBeUndefined();
      expect(spawnEnv["__CFBundleIdentifier"]).toBeUndefined();

      // cmux context needed for workspace-bound commands should survive
      expect(spawnEnv["CMUX_PANEL_ID"]).toBe("panel:7");
      expect(spawnEnv["CMUX_BUNDLED_CLI_PATH"]).toBe("/Applications/cmux.app/Contents/Resources/bin/cmux");

      // Core vars must be present
      expect(spawnEnv["HOME"]).toBeDefined();
      // CODEX_HOME is topology/config-root state consumed by the daemon; unlike
      // every other CODEX_* runtime/auth/session value, it must cross this boundary.
      expect(spawnEnv["CODEX_HOME"]).toBe("/Users/tester/.codex-custom");
      expect(spawnEnv["OPENRIG_PORT"]).toBe("7433");
    } finally {
      // Restore process.env
      for (const [k, v] of Object.entries(saved)) {
        if (v !== undefined) { process.env[k] = v; continue; }
        switch (k) {
          case "GHOSTTY_BIN_DIR": delete process.env["GHOSTTY_BIN_DIR"]; break;
          case "TERM_PROGRAM": delete process.env["TERM_PROGRAM"]; break;
          case "CMUX_WORKSPACE": delete process.env["CMUX_WORKSPACE"]; break;
          case "CMUX_PANEL_ID": delete process.env["CMUX_PANEL_ID"]; break;
          case "CMUX_BUNDLED_CLI_PATH": delete process.env["CMUX_BUNDLED_CLI_PATH"]; break;
          case "CODEX_HOME": delete process.env["CODEX_HOME"]; break;
          case "CODEX_CI": delete process.env["CODEX_CI"]; break;
          case "CODEX_THREAD_ID": delete process.env["CODEX_THREAD_ID"]; break;
          case "COMMAND_MODE": delete process.env["COMMAND_MODE"]; break;
          case "__CFBundleIdentifier": delete process.env["__CFBundleIdentifier"]; break;
        }
      }
    }
  });
});

// OF-31: the daemon is spawned with cwd=$HOME, so every caller-relative path the
// CLI hands it must be rebased against the CALLER's cwd here (same rule as the
// daemon's own anchor on a direct launch).
// workspaces-cn79 (upstream #2737, re-authored): hc ends every process whose START environment carries a terminal's HC_SCOPE when
// that terminal closes. Measured on release-7 faac94b85: a daemon started by `rig daemon start` in an hc terminal ended when the terminal
// closed. The names are restated here, not imported, so a name dropped from the scrub fails this row.
describe("buildDaemonEnv never gives the daemon the starting hc terminal's scope (workspaces-cn79)", () => {
  it("does not carry a starting seat's Beads actor into the daemon", () => {
    const env = buildDaemonEnv({ BEADS_ACTOR: "other-seat@rig", KEEP_ME: "kept" }, { port: 7433, db: "/abs/x.sqlite" });
    expect(env).not.toHaveProperty("BEADS_ACTOR");
    expect(env["KEEP_ME"]).toBe("kept");
  });
  it("drops HC_SCOPE, HC_TERMINAL_ID and HC_TERMINAL_SOCKET, and keeps HC_SESSION and HC_SOCKET (they only pick the core)", () => {
    const env = buildDaemonEnv({
      HC_SCOPE: "129182347-df81f9e67ee91d", HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: "/run/user/1000/herdr-core/t1.sock",
      HC_SESSION: "default", HC_SOCKET: "/run/user/1000/herdr-core/default.sock", KEEP_ME: "kept",
    }, { port: 7433, db: "/abs/x.sqlite" });
    for (const name of ["HC_SCOPE", "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET"]) expect(env, name).not.toHaveProperty(name);
    expect(env).toMatchObject({ HC_SESSION: "default", HC_SOCKET: "/run/user/1000/herdr-core/default.sock", KEEP_ME: "kept" });
  });
});

describe("buildDaemonEnv caller-relative paths (OF-31)", () => {
  const opts = (extra: Record<string, unknown> = {}) => ({ port: 7433, db: "rel/x.sqlite", ...extra });

  it("rebases --db and the transcripts path against the caller's cwd", () => {
    const env = buildDaemonEnv({}, opts({ transcriptsPath: "logs/t" }));
    expect(env["OPENRIG_DB"]).toBe(path.resolve("rel/x.sqlite"));
    expect(env["OPENRIG_TRANSCRIPTS_PATH"]).toBe(path.resolve("logs/t"));
  });

  it("rebases inherited relative single-path env, leaving absolute, list and non-path values alone", () => {
    const env = buildDaemonEnv({
      OPENRIG_HOME: "rh", OPENRIG_WORKSPACE_ROOT: "ws", OPENRIG_TOPOLOGY_ROOT: "/abs/topo",
      OPENRIG_PROGRESS_SCAN_ROOTS: "a:b", OPENRIG_URL: "http://x/dir", OPENRIG_FOO: "bar",
    }, opts());
    expect(env["OPENRIG_HOME"]).toBe(path.resolve("rh"));
    expect(env["OPENRIG_WORKSPACE_ROOT"]).toBe(path.resolve("ws"));
    expect(env["OPENRIG_TOPOLOGY_ROOT"]).toBe("/abs/topo");
    expect(env["OPENRIG_PROGRESS_SCAN_ROOTS"]).toBe("a:b");
    expect(env["OPENRIG_URL"]).toBe("http://x/dir");
    expect(env["OPENRIG_FOO"]).toBe("bar");
  });

  // workspaces-5nd1: OPENRIG_TRANSPORT_CODEX_SOCKET is a boolean setting whose name ends in _SOCKET; it reached the daemon as
  // "<cwd>/true" and the override was rejected. Control: a path-valued name in the same env is still rebased.
  it("leaves the transport.codex_socket boolean alone, while a path-valued name beside it is rebased", () => {
    const env = buildDaemonEnv({ OPENRIG_TRANSPORT_CODEX_SOCKET: "true", OPENRIG_HOME: "rh" }, opts());
    expect(env["OPENRIG_TRANSPORT_CODEX_SOCKET"]).toBe("true");
    expect(env["OPENRIG_HOME"]).toBe(path.resolve("rh"));
  });

  it("does not turn :memory:, ~ or file: values into cwd-relative paths", () => {
    expect(buildDaemonEnv({}, opts({ db: ":memory:" }))["OPENRIG_DB"]).toBe(":memory:");
    const env = buildDaemonEnv({ OPENRIG_HOME: "~/x", OPENRIG_SKILLS_ROOT: "file:y" }, opts());
    expect(env["OPENRIG_HOME"]).toBe("~/x");
    expect(env["OPENRIG_SKILLS_ROOT"]).toBe("file:y");
  });
});

describe("buildDaemonEnv", () => {
  it("preserves only CODEX_HOME because it is topology/config-root state", () => {
    const result = buildDaemonEnv({
      CODEX_HOME: "/Users/tester/.codex-custom",
      CODEX_CI: "1",
      CODEX_THREAD_ID: "thread-123",
      CODEX_SESSION_ID: "session-456",
      CODEX_AUTH_TOKEN: "transient-auth",
    }, { port: 7433, db: "/tmp/test.db" });

    expect(result["CODEX_HOME"]).toBe("/Users/tester/.codex-custom");
    expect(result["CODEX_CI"]).toBeUndefined();
    expect(result["CODEX_THREAD_ID"]).toBeUndefined();
    expect(result["CODEX_SESSION_ID"]).toBeUndefined();
    expect(result["CODEX_AUTH_TOKEN"]).toBeUndefined();
  });

  it("strips terminal/GUI vars and preserves core vars", () => {
    const baseEnv: Record<string, string> = {
      HOME: "/Users/tester",
      PATH: "/opt/homebrew/bin:/usr/bin:/bin",
      USER: "tester",
      SHELL: "/bin/zsh",
      COLORTERM: "truecolor",
      COMMAND_MODE: "unix2003",
      CODEX_CI: "1",
      CODEX_THREAD_ID: "thread-123",
      GHOSTTY_BIN_DIR: "/Applications/Ghostty.app/bin",
      GHOSTTY_RESOURCES_DIR: "/Applications/Ghostty.app/resources",
      GHOSTTY_SHELL_FEATURES: "cursor,title",
      TERM_PROGRAM: "ghostty",
      TERM_PROGRAM_VERSION: "1.0",
      TERMINFO: "/Applications/Ghostty.app/terminfo",
      XPC_FLAGS: "0x0",
      XPC_SERVICE_NAME: "0",
      __CFBundleIdentifier: "com.cmuxterm.app",
      __CF_USER_TEXT_ENCODING: "0x1F5:0x0:0x0",
      CMUX_BUNDLE_ID: "com.cmuxterm.app",
      CMUX_BUNDLED_CLI_PATH: "/Applications/cmux.app/Contents/Resources/bin/cmux",
      CMUX_PANEL_ID: "panel:1",
      CMUX_SOCKET_PATH: "/tmp/cmux.sock",
      CMUX_TAB_ID: "tab:1",
      CMUX_WORKSPACE: "workspace:1",
      CMUX_WORKSPACE_ID: "workspace:1",
      CMUX_SURFACE_ID: "surface:3",
      LANG: "en_US.UTF-8",
    };

    const result = buildDaemonEnv(baseEnv, { port: 7433, host: "127.0.0.1", db: "/tmp/test.db" });

    // Core vars preserved
    expect(result["HOME"]).toBe("/Users/tester");
    expect(result["PATH"]).toBe("/opt/homebrew/bin:/usr/bin:/bin");
    expect(result["USER"]).toBe("tester");
    expect(result["SHELL"]).toBe("/bin/zsh");
    expect(result["LANG"]).toBe("en_US.UTF-8");

    // OPENRIG_* set from opts
    expect(result["OPENRIG_PORT"]).toBe("7433");
    expect(result["OPENRIG_HOST"]).toBe("127.0.0.1");
    expect(result["OPENRIG_DB"]).toBe("/tmp/test.db");

    // Scrubbed vars absent
    expect(result["COLORTERM"]).toBeUndefined();
    expect(result["COMMAND_MODE"]).toBeUndefined();
    expect(result["CODEX_CI"]).toBeUndefined();
    expect(result["CODEX_THREAD_ID"]).toBeUndefined();
    expect(result["GHOSTTY_BIN_DIR"]).toBeUndefined();
    expect(result["GHOSTTY_RESOURCES_DIR"]).toBeUndefined();
    expect(result["GHOSTTY_SHELL_FEATURES"]).toBeUndefined();
    expect(result["TERM_PROGRAM"]).toBeUndefined();
    expect(result["TERM_PROGRAM_VERSION"]).toBeUndefined();
    expect(result["TERMINFO"]).toBeUndefined();
    expect(result["XPC_FLAGS"]).toBeUndefined();
    expect(result["XPC_SERVICE_NAME"]).toBeUndefined();
    expect(result["__CFBundleIdentifier"]).toBeUndefined();
    expect(result["__CF_USER_TEXT_ENCODING"]).toBeUndefined();
    expect(result["CMUX_SOCKET_PATH"]).toBeUndefined();
    expect(result["CMUX_WORKSPACE"]).toBeUndefined();
    expect(result["CMUX_SURFACE_ID"]).toBeUndefined();

    // cmux context needed for workspace-bound commands is preserved
    expect(result["CMUX_BUNDLE_ID"]).toBe("com.cmuxterm.app");
    expect(result["CMUX_BUNDLED_CLI_PATH"]).toBe("/Applications/cmux.app/Contents/Resources/bin/cmux");
    expect(result["CMUX_PANEL_ID"]).toBe("panel:1");
    expect(result["CMUX_TAB_ID"]).toBe("tab:1");
    expect(result["CMUX_WORKSPACE_ID"]).toBe("workspace:1");
  });

  it("explicit opts override inherited OPENRIG_* from base env", () => {
    const baseEnv: Record<string, string> = {
      HOME: "/Users/tester",
      PATH: "/usr/bin",
      OPENRIG_PORT: "9999",
      OPENRIG_DB: "/old/path.db",
    };

    const result = buildDaemonEnv(baseEnv, { port: 7433, host: "127.0.0.1", db: "/new/path.db" });

    expect(result["OPENRIG_PORT"]).toBe("7433");
    expect(result["OPENRIG_DB"]).toBe("/new/path.db");
  });

  // bug-fix slice auth-bearer-tailscale-trust forward-fix:
  // Default-product-launch must NOT export OPENRIG_HOST so daemon's
  // index.ts falls through to the loopback+tailscale multi-bind path.
  describe("auth-bearer-tailscale-trust: explicit-vs-default host signal", () => {
    it("omits OPENRIG_HOST when opts.host is undefined (default-product-launch)", () => {
      const baseEnv: Record<string, string> = { HOME: "/Users/tester", PATH: "/usr/bin" };
      const result = buildDaemonEnv(baseEnv, {
        port: 7433,
        db: "/tmp/test.db",
        // host intentionally omitted — operator never set it (default path)
      });
      expect(result["OPENRIG_HOST"]).toBeUndefined();
      // port + db still flow through
      expect(result["OPENRIG_PORT"]).toBe("7433");
      expect(result["OPENRIG_DB"]).toBe("/tmp/test.db");
    });

    it("sets OPENRIG_HOST when opts.host is explicit (user opt-in)", () => {
      const baseEnv: Record<string, string> = { HOME: "/Users/tester", PATH: "/usr/bin" };
      const result = buildDaemonEnv(baseEnv, {
        port: 7433,
        host: "0.0.0.0",
        db: "/tmp/test.db",
      });
      expect(result["OPENRIG_HOST"]).toBe("0.0.0.0");
    });

    it("S20: inherited OPENRIG_HOST is SCRUBBED — the shell-env-wins premise died (routing env is byte-indistinguishable from opt-in; operator baton qitem-20260827070400). Opt-in rides OPENRIG_BIND_HOST", () => {
      // The old pin encoded the dead-premise design this slice re-grounds: an
      // inherited OPENRIG_HOST was treated as operator opt-in, and a managed
      // environment's injected routing value silently became single-bind policy
      // (the parent lost its Tailscale listener). The dedicated surface carries
      // the same opt-in unambiguously:
      const baseEnv: Record<string, string> = {
        HOME: "/Users/tester",
        PATH: "/usr/bin",
        OPENRIG_HOST: "0.0.0.0",
      };
      const scrubbed = buildDaemonEnv(baseEnv, { port: 7433, db: "/tmp/test.db" });
      expect(scrubbed["OPENRIG_HOST"]).toBeUndefined();
      const optedIn = buildDaemonEnv({ ...baseEnv, OPENRIG_BIND_HOST: "0.0.0.0" }, { port: 7433, db: "/tmp/test.db" });
      expect(optedIn["OPENRIG_BIND_HOST"]).toBe("0.0.0.0"); // the dedicated channel still wins
    });
  });

  // Slice 22 founder-walk-vm-populated-env forward-fix #1: the slice
  // intentionally drops a `--openrig-home` CLI flag in favor of using
  // the process-env-pattern (each `rig` invocation gets its own
  // OPENRIG_HOME via the shell). The slice's "fully isolated state"
  // claim depends on the env contract being honored at module load
  // time — specifically that getOpenRigHome() returns the current
  // env value (not a hardcoded default) and that getDefaultOpenRigPath
  // threads it into derived paths. The module-level constants
  // (OPENRIG_DIR / STATE_FILE / LOG_FILE) are a single snapshot of
  // these functions at load.
  //
  // These regression tests prove the function contract with distinct-
  // value discriminators per banked feedback_poc_regression_must_discriminate.
  describe("slice 22: OPENRIG_HOME env contract for per-process state isolation", () => {
    it("getOpenRigHome respects process.env.OPENRIG_HOME (distinct values yield distinct paths)", async () => {
      const { getOpenRigHome } = await import("../src/openrig-compat.js");
      const saved = process.env["OPENRIG_HOME"];
      try {
        process.env["OPENRIG_HOME"] = "/Users/example/.openrig-blank";
        const blank = getOpenRigHome();
        process.env["OPENRIG_HOME"] = "/Users/example/.openrig-populated";
        const populated = getOpenRigHome();
        expect(blank).toBe("/Users/example/.openrig-blank");
        expect(populated).toBe("/Users/example/.openrig-populated");
        expect(blank).not.toBe(populated);
      } finally {
        if (saved === undefined) delete process.env["OPENRIG_HOME"];
        else process.env["OPENRIG_HOME"] = saved;
      }
    });

    it("getDefaultOpenRigPath threads env-resolved OPENRIG_HOME into derived paths (daemon.json + log)", async () => {
      const { getDefaultOpenRigPath } = await import("../src/openrig-compat.js");
      const saved = process.env["OPENRIG_HOME"];
      try {
        process.env["OPENRIG_HOME"] = "/Users/example/.openrig-blank";
        const blankState = getDefaultOpenRigPath("daemon.json");
        const blankLog = getDefaultOpenRigPath("daemon.log");
        process.env["OPENRIG_HOME"] = "/Users/example/.openrig-populated";
        const populatedState = getDefaultOpenRigPath("daemon.json");
        const populatedLog = getDefaultOpenRigPath("daemon.log");
        expect(blankState).toBe("/Users/example/.openrig-blank/daemon.json");
        expect(populatedState).toBe("/Users/example/.openrig-populated/daemon.json");
        expect(blankLog).toBe("/Users/example/.openrig-blank/daemon.log");
        expect(populatedLog).toBe("/Users/example/.openrig-populated/daemon.log");
        expect(blankState).not.toBe(populatedState);
        expect(blankLog).not.toBe(populatedLog);
      } finally {
        if (saved === undefined) delete process.env["OPENRIG_HOME"];
        else process.env["OPENRIG_HOME"] = saved;
      }
    });

    it("empty OPENRIG_HOME falls back to homedir default (not the literal empty string)", async () => {
      const { getOpenRigHome } = await import("../src/openrig-compat.js");
      const { homedir } = await import("node:os");
      const saved = process.env["OPENRIG_HOME"];
      try {
        process.env["OPENRIG_HOME"] = "";
        const result = getOpenRigHome();
        expect(result).toBe(`${homedir()}/.openrig`);
      } finally {
        if (saved === undefined) delete process.env["OPENRIG_HOME"];
        else process.env["OPENRIG_HOME"] = saved;
      }
    });

    // FF2 regression test (per qitem-20260511115845-ee9a4775): the
    // prior 3 tests verify the openrig-compat function contract but
    // do NOT prove daemon-lifecycle's module-level OPENRIG_DIR /
    // STATE_FILE / LOG_FILE constants pick up OPENRIG_HOME at import
    // time. Future code could hardcode "~/.openrig" in
    // daemon-lifecycle.ts:66-69 and the prior tests would still pass.
    //
    // This test imports daemon-lifecycle FRESH twice via
    // vi.resetModules + dynamic import, with distinct OPENRIG_HOME
    // values per import. Discriminator-distinct paths (per banked
    // feedback_poc_regression_must_discriminate) prove each module
    // load reflects the env that was set at that moment. Will fail
    // if a future contributor hardcodes a literal path or otherwise
    // bypasses openrig-compat helpers at module level.
    it("daemon-lifecycle module-level constants reflect OPENRIG_HOME at import time (slice 22 FF2)", async () => {
      const saved = process.env["OPENRIG_HOME"];
      try {
        // First import — OPENRIG_HOME = blank-slate value
        process.env["OPENRIG_HOME"] = "/Users/example/.openrig-vm-blank-fresh";
        vi.resetModules();
        const blank = await import("../src/daemon-lifecycle.js");

        // Second import — OPENRIG_HOME = populated value (distinct dir;
        // not equal, not a symlink prefix). vi.resetModules clears the
        // module cache so the second import re-evaluates module-level
        // constants under the new env.
        process.env["OPENRIG_HOME"] = "/Users/example/.openrig-vm-populated-fresh";
        vi.resetModules();
        const populated = await import("../src/daemon-lifecycle.js");

        // OPENRIG_DIR — direct snapshot of getOpenRigHome() at module load
        expect(blank.OPENRIG_DIR).toBe("/Users/example/.openrig-vm-blank-fresh");
        expect(populated.OPENRIG_DIR).toBe("/Users/example/.openrig-vm-populated-fresh");
        expect(blank.OPENRIG_DIR).not.toBe(populated.OPENRIG_DIR);

        // STATE_FILE / LOG_FILE — derived as path.join(OPENRIG_DIR, "daemon.{json,log}")
        expect(blank.STATE_FILE).toBe("/Users/example/.openrig-vm-blank-fresh/daemon.json");
        expect(populated.STATE_FILE).toBe("/Users/example/.openrig-vm-populated-fresh/daemon.json");
        expect(blank.STATE_FILE).not.toBe(populated.STATE_FILE);

        expect(blank.LOG_FILE).toBe("/Users/example/.openrig-vm-blank-fresh/daemon.log");
        expect(populated.LOG_FILE).toBe("/Users/example/.openrig-vm-populated-fresh/daemon.log");
        expect(blank.LOG_FILE).not.toBe(populated.LOG_FILE);
      } finally {
        if (saved === undefined) delete process.env["OPENRIG_HOME"];
        else process.env["OPENRIG_HOME"] = saved;
        // Re-reset modules so subsequent tests (and the file-top
        // import of daemon-lifecycle at line 4-19) aren't holding
        // stale references to a module instance bound to a temp env.
        vi.resetModules();
      }
    });
  });

  describe("V1 pre-release CLI/daemon Item 1 — transcript rotation tunables projection", () => {
    it("projects transcriptsLines + transcriptsPollIntervalSeconds into OPENRIG_* env vars when provided", () => {
      const baseEnv: Record<string, string> = { HOME: "/Users/tester", PATH: "/usr/bin" };
      const result = buildDaemonEnv(baseEnv, {
        port: 7433,
        host: "127.0.0.1",
        db: "/tmp/test.db",
        transcriptsLines: 500,
        transcriptsPollIntervalSeconds: 5,
      });
      expect(result["OPENRIG_TRANSCRIPTS_LINES"]).toBe("500");
      expect(result["OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS"]).toBe("5");
    });

    it("omits the transcript rotation env vars when the opts are undefined so the rotation hook falls back to its own defaults", () => {
      const baseEnv: Record<string, string> = { HOME: "/Users/tester", PATH: "/usr/bin" };
      const result = buildDaemonEnv(baseEnv, {
        port: 7433,
        host: "127.0.0.1",
        db: "/tmp/test.db",
      });
      expect(result["OPENRIG_TRANSCRIPTS_LINES"]).toBeUndefined();
      expect(result["OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS"]).toBeUndefined();
    });

    it("scrubs inherited OPENRIG_TRANSCRIPTS_* from the base env when opts override is set, so the daemon honors the file-stored ConfigStore value", () => {
      const baseEnv: Record<string, string> = {
        HOME: "/Users/tester",
        PATH: "/usr/bin",
        OPENRIG_TRANSCRIPTS_LINES: "9999",
        OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS: "60",
      };
      const result = buildDaemonEnv(baseEnv, {
        port: 7433,
        host: "127.0.0.1",
        db: "/tmp/test.db",
        transcriptsLines: 500,
        transcriptsPollIntervalSeconds: 5,
      });
      expect(result["OPENRIG_TRANSCRIPTS_LINES"]).toBe("500");
      expect(result["OPENRIG_TRANSCRIPTS_POLL_INTERVAL_SECONDS"]).toBe("5");
    });
  });
});

describe("ensureWorkspaceScaffold", () => {
  it("does not overwrite existing workspace files", () => {
    const existing: Set<string> = new Set([
      "/tmp/ws",
      path.join("/tmp/ws", "SPEC.md"),
      path.join("/tmp/ws", "missions", "operator-note.md"),
    ]);
    const deps = mockDeps({
      exists: vi.fn((p: string) => existing.has(p)),
      mkdirp: vi.fn((p: string) => { existing.add(p); }),
      writeFile: vi.fn(),
    });

    const result = ensureWorkspaceScaffold("/tmp/ws", deps);

    expect(result.rootCreated).toBe(false);
    expect(result.files.find((f) => f.relPath === "SPEC.md")?.skipped).toBe("exists");
    expect(deps.writeFile).not.toHaveBeenCalledWith(
      path.join("/tmp/ws", "SPEC.md"),
      expect.any(String),
    );
    expect(existing).toContain(path.join("/tmp/ws", "missions", "operator-note.md"));
  });
});

// OPR.0.3.3.04.2 (AC-4): the ONE shared daemon-not-running honest error used by
// the daemon-dependent journey verbs (bootstrap/discover/workspace/workflow).
describe("daemonNotRunningError / printDaemonNotRunning (AC-4 shared honest error)", () => {
  it("daemonNotRunningError is the 3-part fact/consequence/action shape pointing to rig up / rig daemon start", () => {
    const err = daemonNotRunningError();
    expect(err.fact).toContain("Daemon not running");
    expect(err.consequence).toContain("needs a running daemon");
    expect(err.action).toContain("rig up");
    expect(err.action).toContain("rig daemon start");
  });

  it("printDaemonNotRunning (human) emits all three parts on stderr and sets exit code 1", () => {
    const lines: string[] = [];
    const origErr = console.error;
    const origExit = process.exitCode;
    console.error = (...a: unknown[]) => { lines.push(a.join(" ")); };
    process.exitCode = undefined;
    try {
      printDaemonNotRunning();
    } finally {
      console.error = origErr;
    }
    const exit = process.exitCode;
    process.exitCode = origExit;
    const out = lines.join("\n");
    expect(out).toContain("Daemon not running");
    expect(out).toContain("needs a running daemon");
    expect(out).toContain("rig up");
    expect(exit).toBe(1);
  });

  it("printDaemonNotRunning({ json: true }) emits the { error: { fact, consequence, action } } envelope", () => {
    const lines: string[] = [];
    const origLog = console.log;
    const origExit = process.exitCode;
    console.log = (...a: unknown[]) => { lines.push(a.join(" ")); };
    process.exitCode = undefined;
    try {
      printDaemonNotRunning({ json: true });
    } finally {
      console.log = origLog;
    }
    process.exitCode = origExit;
    const parsed = JSON.parse(lines.join("")) as { error: { fact: string; consequence: string; action: string } };
    expect(parsed.error.fact).toContain("Daemon not running");
    expect(parsed.error.consequence).toContain("needs a running daemon");
    expect(parsed.error.action).toContain("rig up");
  });

  // ===================================================================
  // SLICE-05 item-4 (D4) — daemon-status false-negative RED.
  // getDaemonStatus' stateless (no daemon.json) branch returns "stopped" on ANY
  // /healthz throw, conflating a probe TIMEOUT (daemon reachable but slow /healthz,
  // e.g. answers in 400ms > the 250ms status probe) with genuine-down. Runtime repro
  // (REPRO-D4a): a delayed-/healthz shim makes candidate `rig status` say "Daemon not
  // running" while /api serves. RED pins the honest outcome (a slow-but-ANSWERING probe
  // must not be "stopped"); fix-agnostic (widened budget OR timeout-vs-conn-error).
  // Genuine-down (connection error) stays "stopped" (control preserved).
  // ===================================================================
  it("Slice-05 D4 RED: a slow-but-answering /healthz on the no-daemon.json branch must NOT report stopped", async () => {
    const savedUrl = process.env["OPENRIG_URL"];
    delete process.env["OPENRIG_URL"]; // force the no-state (config) branch, not the OPENRIG_URL branch
    vi.useFakeTimers();
    try {
      const deps = mockDeps({
        exists: vi.fn(() => false), // no daemon.json -> stateless branch
        // /healthz ANSWERS 200, but after 400ms — past the 250ms probe, within a sane budget.
        fetch: vi.fn(() => new Promise<{ ok: boolean }>((resolve) => setTimeout(() => { resolve({ ok: true }); }, 400))),
      });
      const statusPromise = getDaemonStatus(deps);
      await vi.runAllTimersAsync();
      const status = await statusPromise;
      expect(status.state).not.toBe("stopped"); // <-- RED: currently "stopped" (timeout conflated with down)
    } finally {
      vi.useRealTimers();
      if (savedUrl !== undefined) process.env["OPENRIG_URL"] = savedUrl;
    }
  });

  it("Slice-05 D4 preserve (GREEN): genuine-down (connection error, no daemon.json) still reports stopped", async () => {
    const savedUrl = process.env["OPENRIG_URL"];
    delete process.env["OPENRIG_URL"];
    try {
      const deps = mockDeps({
        exists: vi.fn(() => false),
        sleep: () => Promise.resolve(),
        fetch: vi.fn(() => Promise.reject(new Error("ECONNREFUSED"))), // connection refused = confirmed down
      });
      const status = await getDaemonStatus(deps);
      expect(status.state).toBe("stopped");
    } finally {
      if (savedUrl !== undefined) process.env["OPENRIG_URL"] = savedUrl;
    }
  });

  // The OTHER independent stateless catch->stopped branch: OPENRIG_URL set (the
  // firsthand D4a repro path). Same false-negative: a slow-but-answering /healthz
  // there is also reported stopped.
  it("Slice-05 D4 RED (OPENRIG_URL branch): a slow-but-answering /healthz must NOT report stopped", async () => {
    const savedUrl = process.env["OPENRIG_URL"];
    process.env["OPENRIG_URL"] = "http://127.0.0.1:9999"; // force the OPENRIG_URL branch
    vi.useFakeTimers();
    try {
      const deps = mockDeps({
        fetch: vi.fn(() => new Promise<{ ok: boolean }>((resolve) => setTimeout(() => { resolve({ ok: true }); }, 400))), // answers > 250ms probe
      });
      const statusPromise = getDaemonStatus(deps);
      await vi.runAllTimersAsync();
      const status = await statusPromise;
      expect(status.state).not.toBe("stopped"); // <-- RED: currently "stopped" (OPENRIG_URL branch catch)
    } finally {
      vi.useRealTimers();
      if (savedUrl !== undefined) process.env["OPENRIG_URL"] = savedUrl;
      else delete process.env["OPENRIG_URL"];
    }
  });

  it("Slice-05 D4 preserve (GREEN, OPENRIG_URL branch): genuine-down (connection error) still reports stopped", async () => {
    const savedUrl = process.env["OPENRIG_URL"];
    process.env["OPENRIG_URL"] = "http://127.0.0.1:9999";
    try {
      const deps = mockDeps({ sleep: () => Promise.resolve(), fetch: vi.fn(() => Promise.reject(new Error("ECONNREFUSED"))) });
      const status = await getDaemonStatus(deps);
      expect(status.state).toBe("stopped");
    } finally {
      if (savedUrl !== undefined) process.env["OPENRIG_URL"] = savedUrl;
      else delete process.env["OPENRIG_URL"];
    }
  });

  it("oi4t.23.466: getDaemonStatus with malformed daemon.json missing pid and no shutdown receipt does not crash in receiptMatchesState", async () => {
    const savedUrl = process.env["OPENRIG_URL"];
    delete process.env["OPENRIG_URL"];
    try {
      const deps = mockDeps({
        exists: vi.fn((p: string) => p.endsWith("daemon.json")),
        readFile: vi.fn((p: string) => (
          p.endsWith("daemon.json")
            ? JSON.stringify({ port: 7331, startedAt: "2026-01-01T00:00:00.000Z" })
            : null
        )),
        isProcessAlive: vi.fn(() => false),
      });
      const status = await getDaemonStatus(deps);
      expect(status.state).toBe("stale");
    } finally {
      if (savedUrl !== undefined) process.env["OPENRIG_URL"] = savedUrl;
    }
  });
});
