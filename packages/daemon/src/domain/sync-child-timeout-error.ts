// workspaces-6rya: domain error for a bounded synchronous child process that exceeded its deadline.
// Pure domain core: zero OS, filesystem, or child_process imports.

/**
 * Thrown when a bounded synchronous child process (`execFileSync`, `spawnSync`, `execSync`)
 * exceeds its timeout and is terminated. Adapters fail closed with this named error rather than
 * collapsing a hung child into a negative domain answer ("not a repo", "absent", "not ignored").
 */
export class SyncChildTimeoutError extends Error {
  readonly code = "SYNC_CHILD_TIMEOUT";

  constructor(
    readonly command: string,
    readonly timeoutMs: number,
  ) {
    super(`synchronous child '${command}' timed out after ${timeoutMs} ms`);
    this.name = "SyncChildTimeoutError";
  }
}
