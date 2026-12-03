import { createHash } from "node:crypto";
import path from "node:path";
import type { DaemonState, StartOptions } from "./daemon-lifecycle.js";

export const LAUNCHD_THROTTLE_SECONDS = 30;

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
    if (job.schema !== "openrig.launchd-supervisor/v1" || path.resolve(job.home) !== path.resolve(ports.home)) {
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
