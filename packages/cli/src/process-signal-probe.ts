export type SignalOutcome = "sent" | "missing" | "not-permitted";

export type SignalKill = (pid: number, signal: 0) => unknown;

type RawSignalClassification =
  | { readonly kind: SignalOutcome }
  | { readonly kind: "unexpected"; readonly error: unknown };

/**
 * Shared POSIX `kill(pid, 0)` classification (workspaces-8idl):
 * only ESRCH means no such process; EPERM means the process EXISTS even though
 * this shell may not signal it (another user's process, a launchd job boundary,
 * or a sandbox such as Codex's).
 */
function classifySignalProbe(pid: number, kill: SignalKill): RawSignalClassification {
  try {
    kill(pid, 0);
    return { kind: "sent" };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM") return { kind: "not-permitted" };
    if (code === "ESRCH") return { kind: "missing" };
    return { kind: "unexpected", error };
  }
}

/** kill(pid, 0) as a three-state outcome for daemon status and liveness reads. */
export function signalProbe(
  pid: number,
  kill: SignalKill = (p, s) => process.kill(p, s),
): SignalOutcome {
  const probed = classifySignalProbe(pid, kill);
  return probed.kind === "unexpected" ? "missing" : probed.kind;
}

/**
 * Boolean existence check built on the same POSIX EPERM/ESRCH rule as `signalProbe`:
 * - `"sent"` or `"not-permitted"` (EPERM) -> `true` (process exists)
 * - `"missing"` (ESRCH) -> `false` (process exited)
 * - any other errno -> throws so unexpected OS failures stay loud.
 */
export function probeProcessExists(
  pid: number,
  kill: SignalKill = (p, s) => process.kill(p, s),
): boolean {
  const probed = classifySignalProbe(pid, kill);
  if (probed.kind === "unexpected") {
    throw new Error(`Cannot verify daemon PID ${String(pid)}: ${String(probed.error)}`, { cause: probed.error });
  }
  return probed.kind !== "missing";
}
