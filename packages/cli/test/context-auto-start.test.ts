import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { contextCommand } from "../src/commands/context.js";
import { prepareDaemonAutoStart } from "../src/daemon-auto-start.js";
import { announceDaemonStartPath } from "../src/node-launchd-daemon.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { must } from "./helpers/must.js";
import { stubChildProcess } from "./helpers/stub-child-process.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import { HC_TESTED_VERSION } from "../src/tmux-health.js";

describe("context add local auto-start", () => {
  let root: string;
  let source: string;
  let previousExit: typeof process.exitCode;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "context-auto-start-"));
    source = join(root, "source");
    mkdirSync(source);
    writeFileSync(join(source, "manifest.yaml"), "name: fixture-pack\nversion: 1.0.0\ntaxonomy: world\nfiles:\n  - path: NOTES.md\n    role: instruction\n");
    writeFileSync(join(source, "NOTES.md"), "fixture context\n");
    vi.stubEnv("OPENRIG_HOME", join(root, "state"));
    vi.stubEnv("OPENRIG_CONTEXT_ROOT", join(root, "context"));
    vi.stubEnv("OPENRIG_DB", join(root, "state", "fixture.sqlite"));
    vi.stubEnv("OPENRIG_TRANSCRIPTS_PATH", join(root, "transcripts"));
    vi.stubEnv("OPENRIG_PORT", "42761");
    vi.stubEnv("OPENRIG_HOST", "127.0.0.1");
    vi.stubEnv("RIGGED_HOST", "");
    previousExit = process.exitCode;
    process.exitCode = undefined;
    vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
  });
  afterEach(() => {
    process.exitCode = previousExit;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  // workspaces-6aty: the preflight's port-availability check opens a REAL socket to the daemon port. The fixture's port (42761) lies in the
  // kernel's ephemeral range, so any listener that happens to hold it (another suite's server bound to port 0) failed the start rows
  // under a loaded full run and not alone. The fixture injects the probe, as the doctor tests do; no row touches the network.
  function fixture(initial: "stopped" | "running" | "unknown" = "stopped", stale = false, portAvailable = true) {
    let started = initial === "running";
    let state: string | null = stale
      ? JSON.stringify({ pid: 900001, port: 42760, host: "127.0.0.1", db: "fixture.sqlite", startedAt: "2026-01-01T00:00:00Z" })
      : null;
    const statePath = join(root, "state", "daemon.json");
    if (state) {
      mkdirSync(join(root, "state"), { recursive: true });
      writeFileSync(statePath, state);
    }
    const lifecycleDeps: LifecycleDeps = { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
      acquireStartLock: () => ({ recordChild: vi.fn(), release: vi.fn() }),
      spawn: vi.fn(() => {
        started = true;
        return stubChildProcess(Object.assign(new EventEmitter(), { pid: 4321, exitCode: null, signalCode: null, unref: vi.fn() }));
      }),
      fetch: vi.fn(() => {
        if (initial === "unknown") return Promise.reject(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }));
        if (!started) return Promise.reject(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ pid: 4321, bind: { mode: "explicit", hosts: ["127.0.0.1"], tailscaleDetected: false } }) });
      }),
      kill: vi.fn(() => true),
      readFile: vi.fn((p) => p === STATE_FILE ? state : null),
      writeFile: vi.fn((p: string, content: string) => { if (p === STATE_FILE) state = content; }),
      removeFile: vi.fn(),
      exists: vi.fn((p) => p === STATE_FILE && state !== null),
      mkdirp: vi.fn(),
      openForAppend: vi.fn(() => 3),
      isProcessAlive: vi.fn(() => started),
      sleep: () => Promise.resolve(),
    };
    const post = vi.fn(() => Promise.resolve({ status: 200, data: { count: 1, entries: [], errors: [] } }));
    const clientFactory = vi.fn(() => asDaemonClient({ post }));
    const preflightExec = vi.fn((cmd: string) => Promise.resolve(cmd === "hc --version" ? `hc ${HC_TESTED_VERSION}` : ""));
    const checkPort = vi.fn<(host: string, port: number) => Promise<boolean>>(() => Promise.resolve(portAvailable));
    const command = () => new Command().exitOverride().addCommand(contextCommand({ lifecycleDeps, clientFactory, preflightExec, checkPort }));
    const add = () => command().parseAsync(["node", "rig", "context", "add", source, "--json"]);
    return { lifecycleDeps, clientFactory, preflightExec, checkPort, post, command, add };
  }

  // workspaces-06u5: the port is checked where the job's daemon will listen, by the daemon's own bind rule (this suite's home: the
  // loopback test listener); a job that records a loopback bind host is refused before any start (D1).
  it("uses the loaded supervisor address for auto-start preflight", async () => {
    const f = fixture();
    f.lifecycleDeps.readLoadedSupervisorJob = () => ({ options: { port: 42762 } });
    const prepared = await prepareDaemonAutoStart(f.lifecycleDeps, f.preflightExec, f.checkPort);
    expect(prepared.preflight.ready).toBe(true);
    expect(f.checkPort).toHaveBeenCalledWith("127.0.0.1", 42762);
    expect(prepared.options.requireSupervisor).toBe(true);
    expect(prepared.options.portExplicit).toBe(true);
  });

  it("a loaded job that records a loopback bind host fails preflight with the daemon's reason, and no port is probed", async () => {
    const f = fixture();
    f.lifecycleDeps.readLoadedSupervisorJob = () => ({ options: { port: 42762, host: "127.0.0.2" } });
    const prepared = await prepareDaemonAutoStart(f.lifecycleDeps, f.preflightExec, f.checkPort);
    expect(prepared.preflight.ready).toBe(false);
    expect(prepared.preflight.checks.find((c) => !c.ok)).toMatchObject({ name: "daemon_listener" });
    expect(f.checkPort).not.toHaveBeenCalled();
  });

  it("auto-starts the loaded job when its address differs from config defaults", async () => {
    vi.stubEnv("OPENRIG_PORT", "");
    vi.stubEnv("OPENRIG_DB", "");
    vi.stubEnv("OPENRIG_HOST", "");
    vi.stubEnv("RIGGED_HOST", "");
    const f = fixture();
    let started = false;
    const jobState = { pid: 4321, port: 42762, host: "127.0.0.1", db: join(root, "job.sqlite"), startedAt: "2026-11-28T00:00:00.000Z" };
    f.lifecycleDeps.readLoadedSupervisorJob = () => ({ options: { port: jobState.port } });
    f.lifecycleDeps.readFile = () => started ? JSON.stringify(jobState) : null;
    f.lifecycleDeps.exists = (file) => started && file.endsWith("daemon.json");
    f.lifecycleDeps.isProcessAlive = () => started;
    f.lifecycleDeps.fetch = () => started
      ? Promise.resolve({ ok: true, json: () => Promise.resolve({ pid: jobState.pid }) })
      : Promise.reject(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
    f.lifecycleDeps.startViaSupervisor = (options) => {
      expect(options.supervisorOverrides?.port).toBeUndefined();
      expect(options.supervisorOverrides?.db).toBeUndefined();
      started = true;
      announceDaemonStartPath("launchd");
      return Promise.resolve(jobState);
    };
    await f.add();
    expect(process.exitCode).toBeUndefined();
    expect(f.checkPort).toHaveBeenCalledWith(jobState.host, jobState.port);
    expect(f.lifecycleDeps.startViaSupervisor).toBeDefined();
    expect(f.clientFactory).toHaveBeenCalledWith("http://127.0.0.1:42762");
    expect(vi.mocked(console.log)).toHaveBeenCalledOnce();
    expect(JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0]))).toMatchObject({ count: 1 });
  });

  it("starts a stopped local daemon with configured paths then syncs the installed pack", async () => {
    const f = fixture();
    await f.add();
    expect(process.exitCode).toBeUndefined();
    expect(f.lifecycleDeps.spawn).toHaveBeenCalledOnce();
    const options = must(vi.mocked(f.lifecycleDeps.spawn).mock.calls[0], "spawn call")[2];
    expect(options.env["OPENRIG_PORT"]).toBe("42761");
    expect(options.env["OPENRIG_DB"]).toBe(join(root, "state", "fixture.sqlite"));
    expect(options.env["OPENRIG_HOST"]).toBeUndefined(); // Routing is not bind intent.
    expect(f.clientFactory).toHaveBeenCalledWith("http://127.0.0.1:42761");
    expect(f.post).toHaveBeenCalledWith("/api/context-packs/library/sync");
    expect(readFileSync(join(root, "context", "fixture-pack", "NOTES.md"), "utf8")).toBe("fixture context\n");
    expect(JSON.parse(String(must(vi.mocked(console.log).mock.calls[0], "console.log call")[0]))).toMatchObject({ count: 1 });
  });

  it("uses a running daemon without a start or preflight", async () => {
    const f = fixture("running");
    await f.add();
    expect(process.exitCode).toBeUndefined();
    expect(f.post).toHaveBeenCalledOnce();
    expect(f.lifecycleDeps.spawn).not.toHaveBeenCalled();
    expect(f.preflightExec).not.toHaveBeenCalled();
  });

  it.each(["OPENRIG_URL", "RIGGED_URL"])("does not auto-start for an explicit %s endpoint", async (key) => {
    vi.stubEnv(key, "http://127.0.0.1:42762");
    const f = fixture();
    await f.add();
    expect(process.exitCode).toBe(1);
    expect(f.lifecycleDeps.spawn).not.toHaveBeenCalled();
    expect(f.post).not.toHaveBeenCalled();
  });

  it("default host selection retains recorded local startup", async () => {
    vi.stubEnv("OPENRIG_HOST", "");
    const f = fixture("stopped", true);
    await f.add();
    expect(process.exitCode).toBeUndefined();
    expect(f.lifecycleDeps.spawn).toHaveBeenCalledOnce();
    expect(f.post).toHaveBeenCalledWith("/api/context-packs/library/sync");
  });

  it.each([
    ["OPENRIG_HOST", false], ["OPENRIG_HOST", true],
    ["RIGGED_HOST", false], ["RIGGED_HOST", true],
    ["config-file", false], ["config-file", true],
  ] as const)("remote selection %s with stale state=%s does not spawn locally", async (source, stale) => {
    vi.stubEnv("OPENRIG_HOST", "");
    if (source === "config-file") {
      mkdirSync(join(root, "state"), { recursive: true });
      writeFileSync(join(root, "state", "config.json"), JSON.stringify({ daemon: { host: "remote.example.invalid" } }));
    } else {
      vi.stubEnv(source, "remote.example.invalid");
    }
    const f = fixture("stopped", stale);
    await f.add();
    expect(f.lifecycleDeps.spawn).not.toHaveBeenCalled();
    expect(f.preflightExec).not.toHaveBeenCalled();
    expect(f.post).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  // workspaces-06u5: OPENRIG_HOST/RIGGED_HOST is routing state, never a bind, so a loopback selection there still starts the default
  // listener. A loopback daemon.host in the config file is a bind host, refused below (D1).
  it.each([
    ["OPENRIG_HOST", "LOCALHOST"],
    ["OPENRIG_HOST", "::1"],
    ["RIGGED_HOST", "0:0:0:0:0:0:0:1"],
  ] as const)("selected loopback %s=%s retains local startup", async (source, host) => {
    vi.stubEnv("OPENRIG_HOST", "");
    vi.stubEnv(source, host);
    const f = fixture();
    await f.add();
    expect(process.exitCode).toBeUndefined();
    expect(f.lifecycleDeps.spawn).toHaveBeenCalledOnce();
    expect(f.post).toHaveBeenCalledWith("/api/context-packs/library/sync");
    const options = must(vi.mocked(f.lifecycleDeps.spawn).mock.calls[0], "spawn call")[2];
    expect(options.env["OPENRIG_HOST"]).toBeUndefined();
  });

  it.each(["LOCALHOST", "[::1]", "127.0.0.1"])("a loopback daemon.host=%s in the config file is refused before any start (D1)", async (host) => {
    vi.stubEnv("OPENRIG_HOST", "");
    mkdirSync(join(root, "state"), { recursive: true });
    writeFileSync(join(root, "state", "config.json"), JSON.stringify({ daemon: { host } }));
    const f = fixture();
    await f.add();
    expect(process.exitCode).toBe(1);
    expect(f.lifecycleDeps.spawn).not.toHaveBeenCalled();
    expect(f.post).not.toHaveBeenCalled();
  });

  it("preserves an unverified daemon result without spawning a replacement", async () => {
    const f = fixture("unknown");
    await f.add();
    expect(process.exitCode).toBe(1);
    expect(f.lifecycleDeps.spawn).not.toHaveBeenCalled();
  });

  it("keeps preflight failures visible and does not spawn", async () => {
    const f = fixture();
    f.preflightExec.mockRejectedValue(new Error("hc missing"));
    await f.add();
    expect(process.exitCode).toBe(1);
    expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain("hc was not found in PATH");
    expect(f.lifecycleDeps.spawn).not.toHaveBeenCalled();
  });

  describe("the daemon-port probe is the test's own, never the network's", () => {
    let listener: Server | undefined;
    afterEach(async () => {
      const activeListener = listener;
      if (activeListener) await new Promise<void>((resolve) => activeListener.close(() => { resolve(); }));
      listener = undefined;
    });

    it("a process that really listens on the daemon port does not stop an auto-start whose probe says the port is free", async () => {
      const server = createServer();
      listener = server;
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      expect(port).toBeGreaterThan(0);
      vi.stubEnv("OPENRIG_PORT", String(port));
      const f = fixture();
      await f.add();
      expect(process.exitCode).toBeUndefined();
      expect(f.checkPort).toHaveBeenCalledWith("127.0.0.1", port);
      expect(f.lifecycleDeps.spawn).toHaveBeenCalledOnce();
    });

    it("a probe that says the port is taken is honoured: the start is refused with the occupied port in the message", async () => {
      const f = fixture("stopped", false, false);
      await f.add();
      expect(process.exitCode).toBe(1);
      expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain("Port 42761 is already in use on 127.0.0.1");
      expect(f.lifecycleDeps.spawn).not.toHaveBeenCalled();
    });
  });

  it("leaves the daemon-free trace command independent", async () => {
    const f = fixture();
    await f.command().parseAsync(["node", "rig", "context", "trace", "--rig", "missing-fixture", "--name", "NOTES.md"]);
    expect(f.lifecycleDeps.fetch).not.toHaveBeenCalled();
    expect(f.lifecycleDeps.spawn).not.toHaveBeenCalled();
  });
});
