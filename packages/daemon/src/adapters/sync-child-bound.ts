// workspaces-6rya: shared adapter boundary helper for bounded synchronous child processes.
// Translates Node's ETIMEDOUT child-process failure into the domain's named SyncChildTimeoutError.
import { SyncChildTimeoutError } from "../domain/sync-child-timeout-error.js";

/** True when Node's execFileSync/execSync/spawnSync ended a child because its `timeout` expired. */
export function isChildTimeoutError(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ETIMEDOUT";
}

/** Re-throw a child-process timeout as the domain's named SyncChildTimeoutError (fail closed). */
export function throwIfChildTimedOut(err: unknown, command: string, timeoutMs: number): void {
  if (isChildTimeoutError(err)) {
    throw new SyncChildTimeoutError(command, timeoutMs);
  }
}
