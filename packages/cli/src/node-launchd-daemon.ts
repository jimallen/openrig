import { DAEMON_STATE_POLICY, OPENRIG_CONFIG_POLICY, readOwnFile } from "@openrig/daemon/credential-file";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { acquireDaemonStartLock } from "./daemon-start-lock.js";
import { DaemonClient, formatDaemonHostForUrl } from "./client.js";
import { fetchWithTimeout } from "./fetch-with-timeout.js";
import { DEFAULT_HOST, type DaemonState, type StartOptions } from "./daemon-lifecycle.js";
import { createLaunchdStartRoute, LAUNCHD_THROTTLE_SECONDS, launchdDaemonLabel, parseLaunchdDaemonJob, type LaunchdDaemonJob } from "./launchd-daemon-route.js";

export const LAUNCHD_JOB_FILE = "launchd-supervisor.json";

/** Both the job and its callers read the same owner-checked configuration. */
export function readLaunchdDaemonJob(home: string): LaunchdDaemonJob {
  const file = path.join(home, LAUNCHD_JOB_FILE);
  const read = readOwnFile(file, OPENRIG_CONFIG_POLICY);
  if (!read.ok) throw new Error(`Cannot read launchd job configuration: ${read.message}`);
  return parseLaunchdDaemonJob(read.content, home);
}

function readState(home: string): DaemonState | null {
  const read = readOwnFile(path.join(home, "daemon.json"), DAEMON_STATE_POLICY);
  if (!read.ok) {
    if (read.problem === "missing") return null;
    throw new Error(`Cannot read daemon state: ${read.message}`);
  }
  let v: unknown;
  try { v = JSON.parse(read.content); } catch { throw new Error("Cannot use malformed daemon state for launchd startup."); }
  if (typeof v !== "object" || v === null || !("pid" in v) || typeof v.pid !== "number" || !Number.isSafeInteger(v.pid) || v.pid <= 0
    || !("port" in v) || typeof v.port !== "number" || !Number.isInteger(v.port) || v.port < 1 || v.port > 65535
    || !("db" in v) || typeof v.db !== "string" || !("startedAt" in v) || typeof v.startedAt !== "string"
    || ("host" in v && v.host !== undefined && typeof v.host !== "string")) {
    throw new Error("Cannot use malformed daemon state for launchd startup.");
  }
  return { pid: v.pid, port: v.port, db: v.db, startedAt: v.startedAt, ...("host" in v && typeof v.host === "string" ? { host: v.host } : {}) };
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw new Error(`Cannot verify daemon PID ${pid}: ${String(error)}`, { cause: error });
  }
}

/** Ascend process parents, accepting a CLI re-exec wrapper without trusting an unrelated PID. */
function descendsFrom(pid: number, ancestor: number): boolean {
  const seen = new Set<number>();
  for (let current = pid; current > 1 && !seen.has(current);) {
    if (current === ancestor) return true;
    seen.add(current);
    let raw: string;
    try { raw = execFileSync("/bin/ps", ["-o", "ppid=", "-p", String(current)], { encoding: "utf8", timeout: 3000 }); }
    catch { return false; }
    const parent = Number(raw.trim());
    if (!Number.isSafeInteger(parent) || parent <= 0) return false;
    current = parent;
  }
  return false;
}

function launchdTarget(label: string): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (uid === undefined) throw new Error("Cannot determine the launchd user domain.");
  return `gui/${uid}/${label}`;
}
function runLaunchctl(args: string[], timeoutMs = 5000): string {
  return execFileSync("/bin/launchctl", args, { encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LC_ALL: "C" } });
}
function isLaunchdJobLoaded(label: string): boolean {
  try { runLaunchctl(["print", launchdTarget(label)]); return true; }
  catch (error) {
    const failure = error as NodeJS.ErrnoException & { status?: number; stderr?: string | Buffer };
    if (failure.status === 113 && String(failure.stderr ?? "").includes(`Could not find service "${label}"`)) return false;
    throw new Error(`Cannot determine whether the launchd job is loaded: ${String(error)}`, { cause: error });
  }
}
/** Use the loaded job's bind address for preflight; an absent job does not alter detached startup. */
export function readLoadedLaunchdDaemonJob(home: string): LaunchdDaemonJob | undefined {
  if (process.platform !== "darwin" || !isLaunchdJobLoaded(launchdDaemonLabel(home))) return undefined;
  return readLaunchdDaemonJob(home);
}

export function announceDaemonStartPath(mode: "launchd" | "detached"): void {
  console.error(mode === "launchd" ? "Daemon start path: launchd supervisor" : "Daemon start path: detached");
}

export function createNodeLaunchdStartRoute(home: string): (options: StartOptions) => Promise<DaemonState | null> {
  return createLaunchdStartRoute({
    platform: process.platform,
    home,
    isLoaded: (label) => Promise.resolve(isLaunchdJobLoaded(label)),
    readJob: () => Promise.resolve(readLaunchdDaemonJob(home)),
    reserve: () => acquireDaemonStartLock(home, "launchd"),
    ensureNotRunning: () => {
      const existing = readState(home);
      if (existing && alive(existing.pid)) throw new Error(`Daemon already running or its PID is in use (${existing.pid}); inspect it before starting.`);
      return Promise.resolve();
    },
    kickstart: (label) => {
      const raw = runLaunchctl(["kickstart", "-p", launchdTarget(label)], (LAUNCHD_THROTTLE_SECONDS + 10) * 1000).trim();
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) <= 0) throw new Error("launchctl did not return a valid supervisor PID.");
      return Promise.resolve(Number(raw));
    },
    waitForDaemon: async (supervisorPid, job) => {
      for (let i = 0; i < 120; i++) {
        const state = readState(home);
        if (state && state.port === job.options.port && path.resolve(state.db) === path.resolve(job.options.db)
          && (!job.options.host || state.host === job.options.host) && alive(state.pid) && descendsFrom(state.pid, supervisorPid)) {
          try {
            let body: unknown;
            const url = `http://${formatDaemonHostForUrl(state.host ?? DEFAULT_HOST)}:${state.port}/healthz`;
            const res = await fetchWithTimeout(new DaemonClient(new URL(url).origin, { redirectPolicy: null }).homeFetch(), url, {}, { // workspaces-8m9u: the one chokepoint; health probe keeps no redirect policy (workspaces-g2ss)
              timeoutMs: 1500, timeoutMessage: "launchd daemon health probe timed out", consumeResponse: async (response) => { body = await response.json(); } });
            if (res.ok && typeof body === "object" && body !== null && "pid" in body && body.pid === state.pid && alive(state.pid)) return state;
          } catch { /* startup is still in progress; do not accept an unverified daemon */ }
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      throw new Error("The launchd job did not publish a healthy daemon descended from its supervisor; inspect launchd and daemon logs.");
    },
    announce: announceDaemonStartPath,
  });
}
