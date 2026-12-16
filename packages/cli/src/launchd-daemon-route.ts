import { createHash } from "node:crypto";
import path from "node:path";
import { STARTUP_CEILING_MS, STARTUP_HEALTHZ_PROBE_TIMEOUT_MS } from "./daemon-startup-budgets.js";
import type { DaemonState, StartOptions } from "./daemon-lifecycle.js";

export const LAUNCHD_THROTTLE_SECONDS = 30;
/** Headroom on top of startOwnedDaemon's STARTUP_CEILING_MS for launchd spawn, CLI boot, and SystemPreflight under load. */
export const LAUNCHD_SUPERVISOR_OVERHEAD_MS = 30_000;
/** Total monotonic wait ceiling while the launchd supervisor stays alive (workspaces-3ctl). */
export const LAUNCHD_STARTUP_CEILING_MS: number = STARTUP_CEILING_MS + LAUNCHD_SUPERVISOR_OVERHEAD_MS;
export const LAUNCHD_POLL_DELAY_MS = 250;
/** POSIX EX_TEMPFAIL: `rig daemon start` exit code when the launchd supervisor is still alive past the 210s ceiling (workspaces-cmdh). */
export const DAEMON_START_PENDING_EXIT_CODE = 75;

/**
 * Thrown when `waitForLaunchdDaemon` reaches its monotonic ceiling while the launchd
 * supervisor process is still alive (workspaces-cmdh). Distinguished from dead-supervisor
 * failures so `rig daemon start` exits 75 (EX_TEMPFAIL) and every caller reports that the
 * daemon is still starting rather than failed.
 */
export class DaemonStartupPendingError extends Error {
  readonly supervisorPid: number;
  readonly ceilingMs: number;
  readonly exitCode: typeof DAEMON_START_PENDING_EXIT_CODE = DAEMON_START_PENDING_EXIT_CODE;

  constructor(supervisorPid: number, ceilingMs: number) {
    super(
      `Daemon is still starting: The launchd job did not publish a healthy daemon descended from its supervisor within ${String(Math.round(ceilingMs / 1000))}s (supervisor pid ${String(supervisorPid)} still alive). Do not start a second daemon; check progress with 'rig daemon status' or inspect launchd and daemon logs.`,
    );
    this.name = "DaemonStartupPendingError";
    this.supervisorPid = supervisorPid;
    this.ceilingMs = ceilingMs;
  }
}

/** One service per OpenRig home, including isolated homes used for private tests. */
export function launchdDaemonLabel(home: string): string {
  return `org.openrig.daemon.${createHash("sha256").update(path.resolve(home)).digest("hex").slice(0, 24)}`;
}

export interface LaunchdDaemonJob {
  schema: "openrig.launchd-supervisor/v1";
  home: string;
  options: { port: number; host?: string; db: string; skipKernelBoot: boolean };
}

/** Validate the shared configuration before either the job or a caller acts on it. */
export function parseLaunchdDaemonJob(text: string, home: string): LaunchdDaemonJob {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error("Invalid launchd job configuration: expected JSON."); }
  if (typeof value !== "object" || value === null || !("schema" in value) || value.schema !== "openrig.launchd-supervisor/v1"
    || !("home" in value) || typeof value.home !== "string" || !path.isAbsolute(value.home)
    || !("options" in value) || typeof value.options !== "object" || value.options === null) {
    throw new Error("Invalid launchd job configuration; regenerate it before starting.");
  }
  if (path.resolve(value.home) !== path.resolve(home)) throw new Error("Launchd job home does not match this OpenRig home.");
  const o = value.options;
  if (!("port" in o) || typeof o.port !== "number" || !Number.isInteger(o.port) || o.port < 1 || o.port > 65535
    || !("db" in o) || typeof o.db !== "string" || !path.isAbsolute(o.db)
    || !("skipKernelBoot" in o) || typeof o.skipKernelBoot !== "boolean"
    || ("host" in o && (typeof o.host !== "string" || o.host.length === 0))) {
    throw new Error("Invalid launchd job configuration options; regenerate it before starting.");
  }
  return { schema: "openrig.launchd-supervisor/v1", home: value.home,
    options: { port: o.port, db: o.db, skipKernelBoot: o.skipKernelBoot, ...("host" in o && typeof o.host === "string" ? { host: o.host } : {}) } };
}

export interface LaunchdWaitPorts {
  readState(): DaemonState | null;
  isAlive(pid: number): boolean;
  descendsFrom(pid: number, ancestor: number): boolean;
  probeHealth(state: DaemonState, timeoutMs: number): Promise<boolean>;
  now(): number;
  sleep(ms: number): Promise<void>;
  ceilingMs?: number;
  probeTimeoutMs?: number;
  pollDelayMs?: number;
}

/**
 * Wait for a kickstarted launchd supervisor to publish a healthy descendant daemon.
 * Bounded by monotonic elapsed time aligned above startOwnedDaemon's STARTUP_CEILING_MS,
 * failing fast as soon as the supervisor exits without publishing a healthy descendant.
 */
export async function waitForLaunchdDaemon(
  supervisorPid: number,
  job: LaunchdDaemonJob,
  ports: LaunchdWaitPorts,
): Promise<DaemonState> {
  const ceilingMs = ports.ceilingMs ?? LAUNCHD_STARTUP_CEILING_MS;
  const probeTimeoutMs = ports.probeTimeoutMs ?? STARTUP_HEALTHZ_PROBE_TIMEOUT_MS;
  const pollDelayMs = ports.pollDelayMs ?? LAUNCHD_POLL_DELAY_MS;
  const deadline = ports.now() + ceilingMs;

  while (ports.now() < deadline) {
    const state = ports.readState();
    if (
      state &&
      state.port === job.options.port &&
      path.resolve(state.db) === path.resolve(job.options.db) &&
      (!job.options.host || state.host === job.options.host) &&
      ports.isAlive(state.pid) &&
      ports.descendsFrom(state.pid, supervisorPid)
    ) {
      const remainingForProbe = deadline - ports.now();
      if (remainingForProbe <= 0) break;
      try {
        const healthy = await ports.probeHealth(state, Math.min(probeTimeoutMs, remainingForProbe));
        if (healthy && ports.now() < deadline && ports.isAlive(state.pid) && ports.isAlive(supervisorPid)) {
          return state;
        }
      } catch {
        /* startup is still in progress; do not accept an unverified daemon */
      }
    }
    if (!ports.isAlive(supervisorPid)) {
      throw new Error(
        `The launchd job did not publish a healthy daemon descended from its supervisor (supervisor pid ${String(supervisorPid)} exited before publishing a healthy daemon); inspect launchd and daemon logs.`,
      );
    }
    const remaining = deadline - ports.now();
    if (remaining <= 0) break;
    await ports.sleep(Math.min(pollDelayMs, remaining));
  }

  if (!ports.isAlive(supervisorPid)) {
    throw new Error(
      `The launchd job did not publish a healthy daemon descended from its supervisor (supervisor pid ${String(supervisorPid)} exited before publishing a healthy daemon); inspect launchd and daemon logs.`,
    );
  }
  throw new DaemonStartupPendingError(supervisorPid, ceilingMs);
}

export interface LaunchdStartPorts {
  platform: string;
  home: string;
  isLoaded(label: string): Promise<boolean>;
  readJob(): Promise<LaunchdDaemonJob>;
  reserve(): { release(): void };
  ensureNotRunning(): Promise<void>;
  kickstart(label: string): Promise<number>;
  waitForDaemon(supervisorPid: number, job: LaunchdDaemonJob): Promise<DaemonState>;
  announce(path: "launchd" | "detached"): void;
}

/** Route a start only when this home's job is loaded. A failed loaded job never falls back to a detached daemon. */
export function createLaunchdStartRoute(ports: LaunchdStartPorts): (options: StartOptions) => Promise<DaemonState | null> {
  return async (requested) => {
    if (ports.platform !== "darwin") return null;
    const label = launchdDaemonLabel(ports.home);
    if (!await ports.isLoaded(label)) { if (!requested.requireSupervisor) ports.announce("detached"); return null; }
    const job = await ports.readJob();
    const jobSchema: string = job.schema;
    if (jobSchema !== "openrig.launchd-supervisor/v1" || path.resolve(job.home) !== path.resolve(ports.home)) {
      throw new Error("The loaded launchd job configuration does not match this OpenRig home; repair the job before starting.");
    }
    for (const key of ["port", "host", "db", "skipKernelBoot"] as const) {
      const value = requested.supervisorOverrides?.[key];
      // A job that records no host takes the default bind (workspaces-u1dw.1 F003; workspaces-06u5: this host's tailnet address, which
      // no declared host equals as a declaration), so any declared host differs from it.
      const expected = job.options[key];
      const same = key === "db" && typeof value === "string" && typeof expected === "string"
        ? path.resolve(value) === path.resolve(expected) : value === expected;
      if (value !== undefined && !same) {
        const flag = key === "skipKernelBoot" ? "--no-kernel / OPENRIG_NO_KERNEL"
          : key === "host" ? "--host / OPENRIG_BIND_HOST"
          : key === "port" ? "--port / OPENRIG_PORT / RIGGED_PORT" : "--db / OPENRIG_DB / RIGGED_DB";
        throw new Error(`Cannot start through launchd: ${flag} differs from the installed job. Update the job configuration or remove the override.`);
      }
    }
    const reservation = ports.reserve();
    try {
      await ports.ensureNotRunning();
      const pid = await ports.kickstart(label);
      const state = await ports.waitForDaemon(pid, job);
      ports.announce("launchd");
      return state;
    } finally { reservation.release(); }
  };
}
