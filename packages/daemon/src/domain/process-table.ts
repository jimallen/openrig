// workspaces-pocg.3 step 4, hexagonal burn-down: how the domain reads the host's process table. It asks for what it judges (a snapshot of the table in a named
// format, the HOME a process was started with, the executable paths of some pids) and never names `ps`, /proc or osascript: the node adapter
// (src/adapters/node-process-table.ts) runs them. The adapter is INSTALLED once at startup, as the process start clock is (process-start-clock.ts), because the
// readers that need it (the native process lister, the resume refresher, the Codex thread-id search) are free functions with many callers; with none installed
// a read says the table is unavailable, never that no process exists.

/** The most `ps` output one process-table read accepts. A busy host printed 17.4 MB (85,038 lines; Sparky,
 *  2026-11-16, workspaces-o9o.67), past the 8 MiB buffer the listers had, and every row was lost at once; this bound is
 *  about 15 times that table. Past it the read fails with ProcessTableTooLargeError, never a silent truncation. */
export const PROCESS_TABLE_MAX_BYTES = 256 * 1024 * 1024;

/** The longest one process-table read may take before `ps` is killed and the read fails (workspaces-o9o.67 review: a hung
 *  `ps` left every caller pending). The native inbox's listers already used this bound. */
export const PROCESS_TABLE_TIMEOUT_MS = 10_000;

/** The process table could not be read (ps missing, failed, timed out or printed past the bound). It is "unavailable",
 *  never "no processes": a consumer that judges identity, liveness or delivery from the table records unknown on it. */
export class ProcessTableUnavailableError extends Error {
  readonly code = "PROCESS_TABLE_UNAVAILABLE";
  constructor(readonly site: string, readonly cause: unknown) {
    super(`${site} could not read the process table: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "ProcessTableUnavailableError";
  }
}

/** `ps` printed more than the bound: the table was not read, and `ps` was stopped. */
export class ProcessTableTooLargeError extends Error {
  readonly code = "PROCESS_TABLE_TOO_LARGE";
  constructor(readonly args: readonly string[], readonly maxBytes: number) {
    super(`ps ${args.join(" ")} printed more than ${maxBytes} bytes, so the process table was not read`);
    this.name = "ProcessTableTooLargeError";
  }
}

/** The two table snapshots the domain parses. `lineage`: `pid ppid pgid tpgid ucomm lstart command`. `start-times`: `pid ppid lstart command`. Both: one header
 *  row first, then one row per process, `lstart` in the C locale (it is locale-formatted, and the parsers expect the English date). */
export type ProcessTableFormat = "lineage" | "start-times";

export interface ProcessTable {
  /** The whole table in `format`. Rejects with ProcessTableUnavailableError (it could not be read) or ProcessTableTooLargeError (past the bound): never an empty table
   *  for a read that failed. */
  snapshot(format: ProcessTableFormat): Promise<string>;
  /** The HOME the process `pid` was started with, or undefined when it cannot be read (the process is gone, the host cannot say, the read timed out). */
  homeOf(pid: number): Promise<string | undefined>;
  /** The OS's own executable path for each of `pids` it can say (not argv[0]); a pid it cannot say is left out. */
  executablePathsOf(pids: readonly number[]): Promise<Map<number, string>>;
}

let installed: ProcessTable | null = null;

/** Installed once at startup (null removes it). Tests that read the real table install the node adapter; the rest read "unavailable". */
export function installProcessTable(table: ProcessTable | null): void {
  installed = table;
}

/** The installed table, or one that is honest about having none. */
export function installedProcessTable(): ProcessTable {
  return installed ?? NO_PROCESS_TABLE;
}

const NO_PROCESS_TABLE: ProcessTable = {
  snapshot: () => Promise.reject(new ProcessTableUnavailableError("process-table", new Error("no process table is installed"))),
  homeOf: () => Promise.resolve(undefined),
  executablePathsOf: () => Promise.resolve(new Map()),
};
