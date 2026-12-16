// workspaces-cmdh: slow-to-listen launchd daemon past the 210s ceiling.
// Bounded at LAUNCHD_STARTUP_CEILING_MS (210s); when the supervisor is still alive at the ceiling,
// waitForLaunchdDaemon throws DaemonStartupPendingError ("Daemon is still starting: ... rig daemon status"),
// rig daemon start exits 75 (EX_TEMPFAIL), dead supervisors still fail with exit 1, and every startDaemon
// caller (rig up, rig start, rig context add) prints the still-starting message without calling it failed.
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";
import { contextCommand } from "../src/commands/context.js";
import { daemonCommand } from "../src/commands/daemon.js";
import { startCommand } from "../src/commands/start.js";
import { upCommand } from "../src/commands/up.js";
import type { DaemonState, LifecycleDeps, StartOptions } from "../src/daemon-lifecycle.js";
import {
  LAUNCHD_STARTUP_CEILING_MS,
  waitForLaunchdDaemon,
  type LaunchdDaemonJob,
} from "../src/launchd-daemon-route.js";

vi.mock("../src/local-origin.js", () => ({ readLocalOrigin: () => undefined }));
vi.mock("../src/system-preflight.js", () => ({
  SystemPreflight: class {
    run() {
      return Promise.resolve({ ready: true, checks: [] });
    }
  },
  quietPreflightExec: () => Promise.resolve(""),
}));

const HOME = "/private/openrig-cmdh";
const JOB: LaunchdDaemonJob = {
  schema: "openrig.launchd-supervisor/v1",
  home: HOME,
  options: { port: 7433, host: "127.0.0.1", db: "/private/openrig-cmdh/db.sqlite", skipKernelBoot: true },
};
const CANDIDATE_STATE: DaemonState = {
  pid: 52300,
  port: 7433,
  host: "127.0.0.1",
  db: "/private/openrig-cmdh/db.sqlite",
  startedAt: "2026-12-07T15:53:56.700Z",
};

function makeStoppedLifecycleDeps(
  startViaSupervisor: (options: StartOptions) => Promise<DaemonState | null>,
): LifecycleDeps {
  const unusedSpawn: LifecycleDeps["spawn"] = () => {
    throw new Error("spawn must not be called when launchd supervisor handles start");
  };
  return {
    startViaSupervisor,
    acquireStartLock: () => ({ recordChild: () => { /* noop */ }, release: () => { /* noop */ } }),
    readLoadedSupervisorJob: () => ({ options: { port: JOB.options.port, host: JOB.options.host } }),
    spawn: unusedSpawn,
    fetch: () => Promise.reject(new Error("ECONNREFUSED")),
    fetchListenerHealth: () => Promise.reject(new Error("ECONNREFUSED")),
    kill: () => false,
    readFile: () => null,
    readStateFile: () => null,
    writeFile: () => { /* noop */ },
    removeFile: () => { /* noop */ },
    exists: () => false,
    mkdirp: () => { /* noop */ },
    openForAppend: () => 0,
    isProcessAlive: () => false,
    processLiveness: () => "dead",
    sleep: () => Promise.resolve(),
  };
}

/** Fake slow-to-listen launchd start route: supervisor stays alive past 210s while listener arrives at 280s. */
function makeSlowLaunchdRoute(supervisorPid = 52292, listenAtMs = 280_000): () => Promise<DaemonState | null> {
  return () => {
    let now = 0;
    return waitForLaunchdDaemon(supervisorPid, JOB, {
      readState: () => (now >= listenAtMs ? CANDIDATE_STATE : null),
      isAlive: () => true,
      descendsFrom: () => true,
      probeHealth: () => Promise.resolve(now >= listenAtMs),
      now: () => now,
      sleep: (ms) => {
        now += ms;
        return Promise.resolve();
      },
    });
  };
}

/** Fake dead-supervisor launchd start route: supervisor exits before publishing a healthy daemon. */
function makeDeadLaunchdRoute(supervisorPid = 52293): () => Promise<DaemonState | null> {
  return () => {
    let now = 0;
    let alive = true;
    return waitForLaunchdDaemon(supervisorPid, JOB, {
      readState: () => null,
      isAlive: () => alive,
      descendsFrom: () => false,
      probeHealth: () => Promise.resolve(false),
      now: () => now,
      sleep: (ms) => {
        now += ms;
        if (now >= 500) alive = false;
        return Promise.resolve();
      },
    });
  };
}

function stubCleanEnv(): void {
  vi.stubEnv("OPENRIG_SESSION_NAME", "");
  vi.stubEnv("RIGGED_SESSION_NAME", "");
  vi.stubEnv("OPENRIG_URL", "");
  vi.stubEnv("RIGGED_URL", "");
  vi.stubEnv("OPENRIG_HC_NO_START_CORE", "1");
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
});

describe("workspaces-cmdh: slow-to-listen launchd daemon past the 210s ceiling", () => {
  it("waitForLaunchdDaemon rejects bounded at 210s with DaemonStartupPendingError when supervisor stays alive past the ceiling", async () => {
    let now = 0;
    let caught: unknown;
    try {
      await waitForLaunchdDaemon(52292, JOB, {
        readState: () => (now >= 280_000 ? CANDIDATE_STATE : null),
        isAlive: () => true,
        descendsFrom: () => true,
        probeHealth: () => Promise.resolve(now >= 280_000),
        now: () => now,
        sleep: (ms) => {
          now += ms;
          return Promise.resolve();
        },
      });
    } catch (err) {
      caught = err;
    }
    expect(now).toBe(LAUNCHD_STARTUP_CEILING_MS);
    expect(caught).toBeInstanceOf(Error);
    if (!(caught instanceof Error)) throw new Error("expected Error");
    expect(caught.name).toBe("DaemonStartupPendingError");
    expect(caught.message).toMatch(/Daemon is still starting/i);
    expect(caught.message).toContain("supervisor pid 52292 still alive");
    expect(caught.message).toContain("within 210s");
    expect(caught.message).toContain("Do not start a second daemon");
    expect(caught.message).toContain("rig daemon status");
    expect(caught.message).not.toMatch(/failed/i);
  });

  it("waitForLaunchdDaemon re-checks supervisor liveness at the final tick: a supervisor that dies during the final sleep throws a dead-supervisor error, not pending", async () => {
    let now = 0;
    let supervisorAlive = true;
    let caught: unknown;
    try {
      await waitForLaunchdDaemon(52294, JOB, {
        readState: () => null,
        isAlive: () => supervisorAlive,
        descendsFrom: () => false,
        probeHealth: () => Promise.resolve(false),
        now: () => now,
        sleep: (ms) => {
          now += ms;
          if (now >= LAUNCHD_STARTUP_CEILING_MS) supervisorAlive = false;
          return Promise.resolve();
        },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    if (!(caught instanceof Error)) throw new Error("expected Error");
    expect(caught.name).not.toBe("DaemonStartupPendingError");
    expect(caught.message).toContain("supervisor pid 52294 exited before publishing a healthy daemon");
  });

  it("rig daemon start exits 75 with still-starting guidance when the launchd supervisor stays alive past 210s", async () => {
    stubCleanEnv();
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    });
    const deps = makeStoppedLifecycleDeps(makeSlowLaunchdRoute(52292));

    await daemonCommand(deps).parseAsync(["start"], { from: "user" });

    expect(process.exitCode).toBe(75);
    const output = errors.join("\n");
    expect(output).toMatch(/Daemon is still starting/i);
    expect(output).toContain("52292");
    expect(output).toContain("Do not start a second daemon");
    expect(output).toContain("rig daemon status");
    expect(output).not.toMatch(/failed/i);
  });

  it("rig daemon start still exits 1 when the launchd supervisor exits before publishing a healthy daemon", async () => {
    stubCleanEnv();
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    });
    const deps = makeStoppedLifecycleDeps(makeDeadLaunchdRoute(52293));

    await daemonCommand(deps).parseAsync(["start"], { from: "user" });

    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("supervisor pid 52293 exited before publishing a healthy daemon");
  });

  it("rig up prints the still-starting message (never failed) and keeps exit 2 on pending start", async () => {
    stubCleanEnv();
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    });
    const deps = makeStoppedLifecycleDeps(makeSlowLaunchdRoute(52295));

    await upCommand({
      lifecycleDeps: deps,
      clientFactory: (url) => new DaemonClient(url),
    }).parseAsync(["demo"], { from: "user" });

    expect(process.exitCode).toBe(2);
    const output = errors.join("\n");
    expect(output).toMatch(/Daemon is still starting/i);
    expect(output).toContain("rig daemon status");
    expect(output).not.toMatch(/failed/i);
  });

  it("rig start prints the still-starting message without 'Daemon start failed:' and keeps exit 2 (while real errors keep the prefix)", async () => {
    stubCleanEnv();
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    });

    await startCommand({
      lifecycleDeps: makeStoppedLifecycleDeps(makeSlowLaunchdRoute(52296)),
      clientFactory: (url) => new DaemonClient(url),
    }).parseAsync([], { from: "user" });

    expect(process.exitCode).toBe(2);
    const pendingOutput = errors.join("\n");
    expect(pendingOutput).toMatch(/Daemon is still starting/i);
    expect(pendingOutput).toContain("rig daemon status");
    expect(pendingOutput).not.toMatch(/failed/i);

    errors.length = 0;
    process.exitCode = undefined;
    await startCommand({
      lifecycleDeps: makeStoppedLifecycleDeps(() => Promise.reject(new Error("port busy"))),
      clientFactory: (url) => new DaemonClient(url),
    }).parseAsync([], { from: "user" });

    expect(process.exitCode).toBe(2);
    expect(errors.join("\n")).toContain("Daemon start failed: port busy");
  });

  it("rig context add prints the still-starting message (never failed) and keeps exit 1 on pending start", async () => {
    stubCleanEnv();
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    });
    const deps = makeStoppedLifecycleDeps(makeSlowLaunchdRoute(52297));

    await contextCommand({
      lifecycleDeps: deps,
      clientFactory: (url) => new DaemonClient(url),
    }).parseAsync(["add", "https://example.invalid/repo.git", "--git"], { from: "user" });

    expect(process.exitCode).toBe(1);
    const output = errors.join("\n");
    expect(output).toMatch(/Daemon is still starting/i);
    expect(output).toContain("rig daemon status");
    expect(output).not.toMatch(/failed/i);
  });
});
