// workspaces-ckoha: domain error for a bounded asynchronous child process that exceeded its deadline and was killed.
// Pure domain core: zero OS, filesystem, or child_process imports.

/**
 * Thrown when a bounded child process run off the event loop (async `execFile`) exceeds its timeout and is killed. Adapters fail closed with
 * this named error rather than collapsing a hung child into a negative domain answer ("no start time", "gone"), as SyncChildTimeoutError
 * does for a synchronous one.
 */
export class ChildProcessTimeoutError extends Error {
  readonly command: string;
  readonly timeoutMs: number;
  readonly code = "CHILD_PROCESS_TIMEOUT";

  constructor(command: string, timeoutMs: number) {
    super(`child '${command}' timed out after ${String(timeoutMs)} ms`);
    this.command = command;
    this.timeoutMs = timeoutMs;
    this.name = "ChildProcessTimeoutError";
  }
}
