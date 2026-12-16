import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startDaemon, STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { acquireDaemonStartLock } from "../src/daemon-start-lock.js";
import { stubChildProcess } from "./helpers/stub-child-process.js";


// workspaces-o9o.181: these rows exercise the configured-daemon fallback. The hermetic fixture home is not the default
// home, and a non-default home never falls back to the built-in daemon address, so the port is configured explicitly here.
beforeEach(() => { vi.stubEnv("OPENRIG_PORT", "7433"); });
afterEach(() => { vi.unstubAllEnvs(); });

afterEach(() => vi.useRealTimers());
function fixture() {
  const files: Map<string, string> = new Map();
  // `fake` is the writable view of the child (ChildProcess.exitCode is read-only); `child` is what the code under test sees.
  const fake = Object.assign(new EventEmitter(), { pid: 12345, exitCode: null as number | null, signalCode: null, unref: vi.fn() });
  const child = stubChildProcess(fake);
  let spawned = false;
  const lock = { recordChild: vi.fn(), release: vi.fn() };
  // workspaces-06u5: a default start in this suite's home (not the default one, OPENRIG_TEST_LISTENER=loopback) is the loopback test listener.
  const body = { pid: child.pid, bind: { mode: "test" as const, hosts: ["127.0.0.1"], tailscaleDetected: false } };
  const deps: LifecycleDeps = { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
    acquireStartLock: vi.fn(() => lock),
    spawn: vi.fn(() => { spawned = true; return child; }),
    fetch: vi.fn(() => { if (!spawned) return Promise.reject(Object.assign(new Error("refused"), { code: "ECONNREFUSED" })); return Promise.resolve({ ok: true, json: () => Promise.resolve(body) }); }),
    kill: vi.fn(() => { fake.exitCode = 0; child.emit("exit", 0, "SIGTERM"); return true; }),
    readFile: (p) => files.get(p) ?? null,
    writeFile: vi.fn((p: string, value: string) => { files.set(p, value); }),
    removeFile: (p) => { files.delete(p); },
    exists: (p) => files.has(p), mkdirp: vi.fn(), openForAppend: () => 3,
    isProcessAlive: () => child.exitCode === null,
  };
  return { deps, child, fake, body, files, lock };
}
const opts = { port: 19873, db: "fixture.sqlite" };
const LOOPBACK = "127.0.0.1";
// workspaces-06u5: an explicit bind is accepted only as this host's tailnet address (D1); these rows say the remote is one.
function ownTailnet(deps: LifecycleDeps, host: string): void {
  deps.ownDaemonEndpoint = ({ port }) => ({ kind: "tailnet", host, port, url: `http://${host}:${String(port)}` });
}

describe("child-bound startup", () => {
  it("publishes a single verified child and rejects a sequential duplicate", async () => {
    const f = fixture();
    const state = await startDaemon(opts, f.deps);
    expect(state.pid).toBe(f.child.pid);
    const before = f.files.get(STATE_FILE);
    await expect(startDaemon(opts, f.deps)).rejects.toThrow(/already running/);
    expect(f.deps.spawn).toHaveBeenCalledTimes(1);
    expect(f.files.get(STATE_FILE)).toBe(before);
    expect(f.lock.release).toHaveBeenLastCalledWith(false);
  });
  it.each(["alive", "dead"])("preserves the winner when the losing child is %s", async (state) => {
    const f = fixture();
    const winner = JSON.stringify({ pid: 45678, port: opts.port, host: LOOPBACK, db: opts.db, startedAt: "2026-09-07T00:00:00Z" });
    f.deps.spawn = vi.fn(() => {
      f.files.set(STATE_FILE, winner);
      if (state === "dead") { f.fake.exitCode = 1; queueMicrotask(() => f.child.emit("exit", 1, null)); }
      return f.child;
    });
    f.deps.fetch = vi.fn(() => { if (!f.files.has(STATE_FILE)) return Promise.reject(new Error("refused")); return Promise.resolve({ ok: true, json: () => Promise.resolve({ ...f.body, pid: 45678 }) }); });
    await expect(startDaemon(opts, f.deps)).rejects.toThrow(/identity mismatch|exited/);
    expect(f.files.get(STATE_FILE)).toBe(winner);
    expect(f.deps.writeFile).not.toHaveBeenCalledWith(STATE_FILE, expect.anything());
    for (const [pid] of vi.mocked(f.deps.kill).mock.calls) expect(pid).toBe(12345);
  });
  it.each([undefined, 888, "12345"])("does not publish missing/mismatched process identity %s", async (pid) => {
    const f = fixture();
    (f.body as { pid: unknown }).pid = pid;
    await expect(startDaemon(opts, f.deps)).rejects.toThrow(/identity mismatch/);
    expect(f.files.has(STATE_FILE)).toBe(false);
  });
  it("requires the same child on every listener", async () => {
    const f = fixture(); f.body.bind.hosts.push("127.0.0.2");
    const fetch = f.deps.fetch;
    f.deps.fetch = (url) => Promise.resolve(url.includes("127.0.0.2")
      ? { ok: true, json: () => Promise.resolve({ ...f.body, pid: 888 }) } : fetch(url));
    await expect(startDaemon(opts, f.deps)).rejects.toThrow(/identity mismatch.*127.0.0.2/);
    expect(f.files.has(STATE_FILE)).toBe(false);
  });
  it("accepts a healthy redacted tailnet listener after verifying the child on loopback", async () => {
    const f = fixture();
    const remote = "100.64.1.2";
    (f.body.bind as { mode: string }).mode = "default";
    f.body.bind.hosts.push(remote);
    f.body.bind.tailscaleDetected = true;
    const owned = f.deps.fetch;
    const anonymous = vi.fn(() => Promise.resolve({ ok: true }));
    f.deps.fetchOwnedStartup = (url) => url.includes(remote)
      ? Promise.resolve({ ok: true, json: () => Promise.resolve({ status: "ok" }) }) : owned(url);
    Object.assign(f.deps, { fetchListenerHealth: anonymous });
    const state = await startDaemon(opts, f.deps);
    expect(state.pid).toBe(f.child.pid);
    expect(anonymous).toHaveBeenCalledWith(`http://${remote}:${String(opts.port)}/healthz`);
  });
  it("never falls back to the home-token fetch if the listener probe is absent", async () => {
    vi.useFakeTimers();
    const f = fixture();
    const remote = "100.64.1.2";
    (f.body.bind as { mode: string }).mode = "default";
    f.body.bind.hosts.push(remote);
    f.body.bind.tailscaleDetected = true;
    Reflect.deleteProperty(f.deps, "fetchListenerHealth");
    const result = startDaemon(opts, f.deps).catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    expect(await result).toBeInstanceOf(Error);
    expect(vi.mocked(f.deps.fetch).mock.calls.every(([url]) => !url.includes(remote))).toBe(true);
    expect(f.files.has(STATE_FILE)).toBe(false);
  });
  it.each(["unhealthy", "connection refused"])("refuses a reported tailnet listener: %s", async (outcome) => {
    const f = fixture();
    const remote = "100.64.1.2";
    (f.body.bind as { mode: string }).mode = "default";
    f.body.bind.hosts.push(remote);
    f.body.bind.tailscaleDetected = true;
    Object.assign(f.deps, { fetchListenerHealth: () => outcome === "connection refused"
      ? Promise.reject(Object.assign(new Error("not bound"), { code: "ECONNREFUSED" })) : Promise.resolve({ ok: false }) });
    // workspaces-06u5: a listener that stays so is refused at the startup ceiling, not on its first answer (the clock is injected).
    let now = 0;
    Object.assign(f.deps, { startupNow: () => now, sleep: (ms: number) => { now += ms; return Promise.resolve(); } });
    await expect(startDaemon(opts, f.deps)).rejects.toThrow(/listener adoption gate/);
    expect(now).toBe(180_000);
    expect(f.files.has(STATE_FILE)).toBe(false);
  });
  it("keeps child identity checks for an explicit non-loopback-only bind", async () => {
    const f = fixture();
    const remote = "100.64.1.2";
    f.body.bind.hosts = [remote];
    (f.body.bind as { mode: string }).mode = "explicit";
    const owned = f.deps.fetch;
    f.deps.fetchOwnedStartup = (url) => url.includes(remote)
      ? Promise.resolve({ ok: true, json: () => Promise.resolve({ status: "ok" }) }) : owned(url);
    const anonymous = vi.fn(() => Promise.resolve({ ok: true }));
    Object.assign(f.deps, { fetchListenerHealth: anonymous });
    ownTailnet(f.deps, remote);
    await expect(startDaemon({ ...opts, host: remote }, f.deps)).rejects.toThrow(/identity mismatch/);
    expect(anonymous).not.toHaveBeenCalled();
    expect(f.files.has(STATE_FILE)).toBe(false);
  });
  it("accepts a matching child on an explicit non-loopback-only bind using its existing identity probe", async () => {
    const f = fixture();
    const remote = "100.64.1.2";
    f.body.bind.hosts = [remote];
    (f.body.bind as { mode: string }).mode = "explicit";
    const owned = vi.fn((url: string) => f.deps.fetch(url));
    f.deps.fetchOwnedStartup = owned;
    const anonymous = vi.fn(() => Promise.resolve({ ok: true }));
    Object.assign(f.deps, { fetchListenerHealth: anonymous });
    ownTailnet(f.deps, remote);
    const state = await startDaemon({ ...opts, host: remote }, f.deps);
    expect(state.pid).toBe(f.child.pid);
    expect(owned).toHaveBeenCalledTimes(2);
    expect(anonymous).not.toHaveBeenCalled();
  });
  it("does not convert an indeterminate required listener into success", async () => {
    vi.useFakeTimers();
    const f = fixture(); f.body.bind.hosts.push("127.0.0.2");
    const fetch = f.deps.fetch;
    f.deps.fetch = (url) => { if (url.includes("127.0.0.2")) return Promise.reject(new Error("timeout")); return Promise.resolve(fetch(url)); };
    const result = startDaemon(opts, f.deps).catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    expect(await result).toBeInstanceOf(Error); expect(f.files.has(STATE_FILE)).toBe(false);
  });
  it("tracks child exit while the health response is pending", async () => {
    const f = fixture(); const fetch = f.deps.fetch;
    f.deps.fetch = async (url) => {
      await fetch(url);
      queueMicrotask(() => { f.fake.exitCode = 1; f.child.emit("exit", 1, null); });
      return { ok: true, json: () => new Promise(() => { /* noop */ }) };
    };
    await expect(startDaemon(opts, f.deps)).rejects.toThrow(/exited/);
    expect(f.files.has(STATE_FILE)).toBe(false);
  });
  it("handles an asynchronous native spawn error without a PID", async () => {
    const f = fixture();
    f.deps.spawn = () => {
      (f.child as { pid: number | undefined }).pid = undefined;
      queueMicrotask(() => f.child.emit("error", new Error("ENOENT")));
      return f.child;
    };
    await expect(startDaemon(opts, f.deps)).rejects.toThrow(/valid child PID|failed to spawn/);
    await Promise.resolve();
    expect(f.files.has(STATE_FILE)).toBe(false); expect(f.deps.kill).not.toHaveBeenCalled();
  });
  it("observes owned-child cleanup even when process inspection cannot confirm liveness", async () => {
    const f = fixture(); f.body.pid = 999;
    f.deps.isProcessAlive = () => false;
    const kill = f.deps.kill;
    f.deps.kill = vi.fn((...args: Parameters<LifecycleDeps["kill"]>) => {
      expect(f.lock.release).not.toHaveBeenCalled();
      return kill(...args);
    });
    await expect(startDaemon(opts, f.deps)).rejects.toThrow(/identity mismatch/);
    expect(f.deps.kill).toHaveBeenCalledWith(12345, "SIGTERM");
    expect(f.child.exitCode).toBe(0);
    expect(f.lock.release).toHaveBeenCalledWith(false);
  });
  it.each([false, true])("rejects physical death during publication and preserves a replacement owner: %s", async (replacement) => {
    const f = fixture(); let physicallyAlive = true;
    f.deps.isProcessAlive = () => physicallyAlive;
    const write = f.deps.writeFile;
    const winner = JSON.stringify({ pid: 45678, port: opts.port, host: LOOPBACK, db: opts.db, startedAt: "2026-09-07T00:00:00Z" });
    f.deps.writeFile = (p, value) => {
      write(p, value);
      if (p === STATE_FILE) {
        physicallyAlive = false; // exitCode/event still undelivered during this turn
        if (replacement) f.files.set(p, winner);
      }
    };
    await expect(startDaemon(opts, f.deps)).rejects.toThrow(/at state publication/);
    expect(f.files.get(STATE_FILE)).toBe(replacement ? winner : undefined);
    for (const [pid] of vi.mocked(f.deps.kill).mock.calls) expect(pid).toBe(12345);
  });
  it.each([true, false])("retains the reservation for an unconfirmed child exit when isProcessAlive is %s", async (observedAlive) => {
    vi.useFakeTimers();
    const f = fixture(); f.body.pid = 999; f.deps.kill = vi.fn(() => true);
    f.deps.isProcessAlive = () => observedAlive;
    const result = startDaemon(opts, f.deps).catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    expect((await result as Error).message).toMatch(/reservation retained/);
    expect(f.lock.release).toHaveBeenCalledWith(true);
    expect(f.files.has(STATE_FILE)).toBe(false);
  });
  it("does not mistake a child error event for confirmed exit", async () => {
    vi.useFakeTimers();
    const f = fixture(); f.body.pid = 999;
    f.deps.kill = () => {
      queueMicrotask(() => f.child.emit("error", new Error("signal failed")));
      return false;
    };
    const result = startDaemon(opts, f.deps).catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    expect((await result as Error).message).toMatch(/exit is unconfirmed/);
    expect(f.child.exitCode).toBeNull();
    expect(f.lock.release).toHaveBeenCalledWith(true);
  });
});

describe("local startup reservation", () => {
  it("excludes the second launcher and releases after the owner completes", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-start-lock-"));
    try {
      const lock = acquireDaemonStartLock(home); lock.recordChild(1234);
      expect(fs.readFileSync(path.join(home, "daemon-start.lock"), "utf8")).toContain('"childPid":1234');
      expect(() => acquireDaemonStartLock(home)).toThrow(/already reserved/);
      lock.release(); const next = acquireDaemonStartLock(home); next.release();
      expect(fs.existsSync(path.join(home, "daemon-start.lock"))).toBe(false);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  it("excludes concurrent launchd requests without blocking their supervised daemon", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-start-lock-"));
    try {
      const launchd = acquireDaemonStartLock(home, "launchd");
      expect(() => acquireDaemonStartLock(home, "launchd")).toThrow(/already reserved/);
      const daemon = acquireDaemonStartLock(home);
      daemon.release();
      launchd.release();
      const next = acquireDaemonStartLock(home, "launchd");
      next.release();
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  it("preserves abandoned evidence and never releases a replacement owner's file", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-start-lock-"));
    try {
      const file = path.join(home, "daemon-start.lock"), archive = file + ".previous";
      const first = acquireDaemonStartLock(home); first.release(true);
      expect(() => acquireDaemonStartLock(home)).toThrow(/already reserved/);
      fs.renameSync(file, archive);
      const second = acquireDaemonStartLock(home); fs.renameSync(file, file + ".second");
      const third = acquireDaemonStartLock(home); second.release();
      expect(fs.existsSync(file)).toBe(true); third.release();
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
});
