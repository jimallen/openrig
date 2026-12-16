import { execFile } from "node:child_process";
import path from "node:path";
import type { WorktreeProcess } from "../domain/worktree-sweep.js";

/** Where macOS/Linux keep `ps`. Matches darwin-lsof-cwds.ts SYSTEM_PATH. */
export const PROCESS_DETAILS_PATH = "/usr/sbin:/usr/bin:/sbin:/bin";
export const PROCESS_DETAILS_MAX_BYTES: number = 64 * 1024 * 1024;
/** Bounded timeout matching darwin-lsof-cwds.ts COMMAND_TIMEOUT_MS (15 s + SIGKILL). */
export const PROCESS_DETAILS_TIMEOUT_MS = 15_000;

export interface ProcessDetailsOptions {
  searchPath?: string;
  timeoutMs?: number;
  trackedProbePids?: Set<number>;
}

function isKilledError(err: Error): boolean {
  return "killed" in err && err.killed === true;
}

function errorCodeOf(err: Error): unknown {
  return "code" in err ? err.code : undefined;
}

/** Format a `ps details` failure in the same structured form as `darwin-lsof-cwds.ts` (`failure()`). */
export function formatProcessDetailsError(err: Error, stderr: string): string {
  if (isKilledError(err)) return "ps details could not run (inspection-timeout)";
  const code = errorCodeOf(err);
  if (typeof code === "number") {
    const trimmed = stderr.trim();
    return `ps details exited ${String(code)}${trimmed ? `: ${trimmed.slice(0, 200)}` : ""}`;
  }
  return `ps details could not run (${typeof code === "string" ? `${code}: ${err.message}` : err.message})`;
}

export function parseProcessDetailsOutput(stdout: string): Map<number, Omit<WorktreeProcess, "cwd">> {
  const result: Map<number, Omit<WorktreeProcess, "cwd">> = new Map();
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const [, pidText, ppidText, startedAt, command] = m;
    if (pidText === undefined || ppidText === undefined || startedAt === undefined || command === undefined) {
      throw new Error(`Unexpected ps details capture mismatch on line: ${line}`);
    }
    const pid = Number(pidText);
    result.set(pid, { pid, ppid: Number(ppidText), startedAt, command: path.basename(command) });
  }
  return result;
}

/** Details are read without signalling a process. The cwd reader independently limits records to this uid. */
export async function processDetails(opts: ProcessDetailsOptions = {}): Promise<Map<number, Omit<WorktreeProcess, "cwd">>> {
  const searchPath = opts.searchPath ?? PROCESS_DETAILS_PATH;
  const timeoutMs = opts.timeoutMs ?? PROCESS_DETAILS_TIMEOUT_MS;
  const trackedProbePids = opts.trackedProbePids;
  const stdout = await new Promise<string>((resolve, reject) => {
    const tracked: { pid: number | undefined } = { pid: undefined };
    const child = execFile("ps", ["-A", "-ww", "-o", "pid=,ppid=,lstart=,comm="], {
      encoding: "utf8",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: PROCESS_DETAILS_MAX_BYTES,
      env: { PATH: searchPath, LC_ALL: "C" },
    }, (err, output, stderr) => {
      if (trackedProbePids && typeof tracked.pid === "number" && tracked.pid > 0) {
        trackedProbePids.delete(tracked.pid);
      }
      if (err) {
        reject(new Error(formatProcessDetailsError(err, stderr), { cause: err }));
        return;
      }
      resolve(output);
    });
    tracked.pid = child.pid;
    if (trackedProbePids && typeof tracked.pid === "number" && tracked.pid > 0) {
      trackedProbePids.add(tracked.pid);
    }
  });
  return parseProcessDetailsOutput(stdout);
}
