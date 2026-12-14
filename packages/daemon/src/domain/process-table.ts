// workspaces-pocg.3 step 4, hexagonal burn-down: how the domain reads the host's process table. It asks for what it judges (a snapshot of the table in a named
// format, the HOME a process was started with, the executable paths of some pids) and never names `ps`, /proc or osascript: the node adapter
// (src/adapters/node-process-table.ts) runs them. The composition root (startup.ts) builds the adapter once and HANDS it to each reader, as a lister or a home resolver; nothing
// installs it and no module holds it. A reader that is not handed one reads UNAVAILABLE_PROCESS_TABLE: unavailable, never "no process exists".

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
  readonly args: readonly string[];
  readonly maxBytes: number;
  readonly code = "PROCESS_TABLE_TOO_LARGE";
  constructor(args: readonly string[], maxBytes: number) {
    super(`ps ${args.join(" ")} printed more than ${String(maxBytes)} bytes, so the process table was not read`);
    this.args = args;
    this.maxBytes = maxBytes;
    this.name = "ProcessTableTooLargeError";
  }
}

/** The table snapshots the domain parses. `lineage`: `pid ppid pgid tpgid ucomm lstart command`. `start-times`: `pid ppid lstart command`.
 *  `memory-watch`: `pid ppid uid rss ucomm lstart` (intentionally omits `command`/argv so host-wide scans never read other users' arguments).
 *  Each of those has one header row first, then one row per process, `lstart` in the C locale (it is locale-formatted, and the parsers expect the English date).
 *  `argv`: `pid ppid args` and `foreground-groups`: `pgid tpgid comm args` (the native inbox's reads; workspaces-dd32 moved them behind this port) have NO
 *  header row, never truncate argv, and keep the daemon's own locale.
 *  Every snapshot of a host's table goes through one ProcessTableScanGate (domain/process-table-scan-gate.ts): one scan per format at a time, each
 *  caller answered by a scan that started after it asked, and a cap on scans running at once. */
export type ProcessTableFormat = "lineage" | "start-times" | "memory-watch" | "argv" | "foreground-groups";

/** The two variables that say where a Codex process records its conversations. */
export interface CodexProcessEnvironment { readonly HOME?: string; readonly CODEX_HOME?: string }

export interface ProcessTable {
  /** The whole table in `format`. Rejects with ProcessTableUnavailableError (it could not be read) or ProcessTableTooLargeError (past the bound): never an empty table
   *  for a read that failed. */
  snapshot(format: ProcessTableFormat): Promise<string>;
  /** The HOME the process `pid` was started with, or undefined when it cannot be read (the process is gone, the host cannot say, the read timed out). */
  homeOf(pid: number): Promise<string | undefined>;
  /** The HOME and CODEX_HOME the process `pid` was started with (each absent when unset), or undefined when the environment cannot be read
   *  (workspaces-43k2.68: a Codex process records into its own CODEX_HOME; domain/codex-thread-id.ts codexHomeOfEnvironment says which). */
  codexEnvironmentOf(pid: number): Promise<CodexProcessEnvironment | undefined>;
  /** The OS's own executable path for each of `pids` it can say (not argv[0]); a pid it cannot say is left out. Rejects with
   *  ProcessTableUnavailableError when the read itself failed (workspaces-hjy1: an osascript timeout under load), never an empty map for it. */
  executablePathsOf(pids: readonly number[]): Promise<Map<number, string>>;
}

/** The table of a host that has none: a snapshot says it is unavailable, never that no process exists. It is the default of every consumer that is not handed a table; production
 *  hands the real one from the composition root (startup.ts), and test/process-table-wiring.test.ts proves each production construction does. No module-level state holds a table. */
export const UNAVAILABLE_PROCESS_TABLE: ProcessTable = {
  snapshot: () => Promise.reject(new ProcessTableUnavailableError("process-table", new Error("no process table was handed to this reader"))),
  homeOf: () => Promise.resolve(undefined),
  codexEnvironmentOf: () => Promise.resolve(undefined),
  // workspaces-hjy1 N1: unavailable like its snapshot, as the port states: never an empty map for a read that could not be made.
  executablePathsOf: () => Promise.reject(new ProcessTableUnavailableError("process-table.executable_paths", new Error("no process table was handed to this reader"))),
};
