// The domain asks for structured process facts, process environments, and executable paths.
// The node adapter runs host commands and parses their output. The composition root builds
// one adapter and hands it to readers. A reader handed none sees unavailable, never "no process exists".
import type { ProcessStartInstant } from "./process-start-stamp.js";

/** The most `ps` output one process-table read accepts. A busy host printed 17.4 MB (85,038 lines; Sparky,
 *  2026-11-16, workspaces-o9o.67), past the 8 MiB buffer the listers had, and every row was lost at once; this bound is
 *  about 15 times that table. Past it the read fails with ProcessTableTooLargeError, never a silent truncation. */
export const PROCESS_TABLE_MAX_BYTES: number = 256 * 1024 * 1024;

/** The longest one process-table read may take before `ps` is killed and the read fails (workspaces-o9o.67 review: a hung
 *  `ps` left every caller pending). The native inbox's listers already used this bound. */
export const PROCESS_TABLE_TIMEOUT_MS = 10_000;

/** The process table could not be read (ps missing, failed, timed out or printed past the bound). It is "unavailable",
 *  never "no processes": a consumer that judges identity, liveness or delivery from the table records unknown on it. */
export class ProcessTableUnavailableError extends Error {
  readonly site: string;
  override readonly cause: unknown;
  readonly code = "PROCESS_TABLE_UNAVAILABLE";
  constructor(site: string, cause: unknown) {
    super(`${site} could not read the process table: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.site = site;
    this.cause = cause;
    this.name = "ProcessTableUnavailableError";
  }
}

/** `ps` printed more than the bound: the table was not read, and `ps` was stopped. */
export class ProcessTableTooLargeError extends Error {
  readonly operation: string;
  readonly maxBytes: number;
  readonly code = "PROCESS_TABLE_TOO_LARGE";
  constructor(operation: string, maxBytes: number) {
    super(`${operation} printed more than ${String(maxBytes)} bytes, so the process table was not read`);
    this.operation = operation;
    this.maxBytes = maxBytes;
    this.name = "ProcessTableTooLargeError";
  }
}

/** Host process facts are returned as records. The adapter owns the OS command and its text format: a start is a ProcessStartInstant
 *  (workspaces-43k2.99), never the text the OS printed it as. */

export interface ProcessLineageRow {
  pid: number;
  ppid: number;
  pgid: number;
  tpgid: number;
  executableName: string;
  startedAt: ProcessStartInstant;
  command: string;
}

export interface ProcessStartTimeRow { pid: number; ppid: number; startedAt: ProcessStartInstant; command: string }
export interface ProcessMemoryRow {
  readonly pid: number;
  readonly ppid: number;
  readonly uid: number;
  readonly rssBytes: number;
  readonly ucomm: string;
  readonly startedAt: ProcessStartInstant;
  readonly executablePath?: string | undefined;
}
export type ProcessTableParseResult =
  | { readonly ok: true; readonly rows: readonly ProcessMemoryRow[]; readonly skippedRows: number; readonly skippedReasons: readonly string[] }
  | { readonly ok: false; readonly reason: string };
export interface ProcessArgvRow { pid: number; ppid: number; args: string }
export interface ForegroundGroupProgram { name: string; argv0: string }

/** The two variables that say where a Codex process records its conversations. */
export interface CodexProcessEnvironment { readonly HOME?: string; readonly CODEX_HOME?: string }

export interface ProcessTable {
  /** Process lineage and identity facts. A failed read rejects rather than returning an empty list. */
  listLineage(): Promise<ProcessLineageRow[]>;
  listStartTimes(): Promise<ProcessStartTimeRow[]>;
  listMemoryWatch(): Promise<ProcessTableParseResult>;
  listArgv(): Promise<ProcessArgvRow[]>;
  listForegroundGroups(pgid: number): Promise<ForegroundGroupProgram[]>;
  /** The HOME the process `pid` was started with, or undefined when it cannot be read (the process is gone, the host cannot say, the read timed out). */
  homeOf(pid: number): Promise<string | undefined>;
  /** The HOME and CODEX_HOME the process `pid` was started with (each absent when unset), or undefined when the environment cannot be read
   *  (workspaces-43k2.68: a Codex process records into its own CODEX_HOME; domain/codex-thread-id.ts codexHomeOfEnvironment says which). */
  codexEnvironmentOf(pid: number): Promise<CodexProcessEnvironment | undefined>;
  /** The OS's own executable path for each of `pids` it can say (not argv[0]); a pid it cannot say is left out. Rejects with
   *  ProcessTableUnavailableError when the read itself failed (workspaces-hjy1: an osascript timeout under load), never an empty map for it. */
  executablePathsOf(pids: readonly number[]): Promise<Map<number, string>>;
}

/** The table of a host that has none: every list says it is unavailable, never that no process exists. It is the default of every consumer that is not handed a table; production
 *  hands the real one from the composition root (startup.ts), and test/process-table-wiring.test.ts proves each production construction does. No module-level state holds a table. */
export const UNAVAILABLE_PROCESS_TABLE: ProcessTable = {
  listLineage: () => Promise.reject(new ProcessTableUnavailableError("process-table", new Error("no process table was handed to this reader"))),
  listStartTimes: () => Promise.reject(new ProcessTableUnavailableError("process-table", new Error("no process table was handed to this reader"))),
  listMemoryWatch: () => Promise.reject(new ProcessTableUnavailableError("process-table", new Error("no process table was handed to this reader"))),
  listArgv: () => Promise.reject(new ProcessTableUnavailableError("process-table", new Error("no process table was handed to this reader"))),
  listForegroundGroups: () => Promise.reject(new ProcessTableUnavailableError("process-table", new Error("no process table was handed to this reader"))),
  homeOf: () => Promise.resolve(undefined),
  codexEnvironmentOf: () => Promise.resolve(undefined),
  // workspaces-hjy1 N1: unavailable like its lists, as the port states: never an empty map for a read that could not be made.
  executablePathsOf: () => Promise.reject(new ProcessTableUnavailableError("process-table.executable_paths", new Error("no process table was handed to this reader"))),
};
