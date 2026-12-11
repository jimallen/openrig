// workspaces-oi4t.12: test fixture cleanup fails loud. A removal (or a registry read) that is refused names the path and the
// error code and fails the file or the run that owns it, instead of leaving the path for a later file to trip over unnamed.

/** A refused cleanup step on `target`: the message names the path and the error code; the error itself is the cause. */
export function cleanupError(action: string, target: string, error: unknown): Error {
  const code = error !== null && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code : "unknown";
  return new Error(`Cannot ${action} ${target} (${code}): ${String(error)}`, { cause: error });
}

/** Nothing for no failure, the failure itself for one, and one AggregateError carrying every message for several. */
export function throwCleanupFailures(failures: readonly Error[]): void {
  const [first] = failures;
  if (first === undefined) return;
  if (failures.length === 1) throw first;
  throw new AggregateError(failures, failures.map((failure) => failure.message).join("; "));
}

/** A caught value as an Error, so a failure list can carry it beside the cleanup failures. */
export function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error), { cause: error });
}
