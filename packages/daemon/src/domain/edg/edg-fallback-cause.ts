// workspaces-q082e: why an EDG graph fell back to its author (GraphStatus "aborted_fallback"). Before this, every fallback was one
// status, and the usage counters printed all of them as guard misses: a step timeout, a spent wall budget and a failed action read as a
// guard that missed. The cause is named by whoever halted the graph, in the words it already uses:
//   - the in-seat runner: its HaltReason kinds, verbatim (edg-run.ts), so a guard miss is exactly the scheduler's guard_miss;
//   - the daemon's queue continuation: its own refusal and failure reasons (edg-continuation), the remote-watch family as one cause;
//   - the daemon workflow's guarded exec: exec_refused, when a pre-exec check (policy, provenance, relink, cwd) refused to run it.
// "unknown" is a fallback recorded before the cause was kept, or a reason this build does not know. It is never counted as a guard miss.
import type { HaltReason } from "./edg-run.js";

export const FALLBACK_CAUSES = [
  "guard_miss", "ambiguous", "timed_out", "cwd_refused", "action_executor_unavailable", "unresolved_successor", "action_failed",
  "wall_budget", "no_eligible_step", "unconsumed_failure", "interrupted",
  "multiple_eligible_conflict", "unwatched_qitem_refused", "interrupted_async_step", "remote_watch_failed",
  "exec_refused",
  "unknown",
] as const;

export type FallbackCause = (typeof FALLBACK_CAUSES)[number];

const CAUSES: ReadonlySet<string> = new Set(FALLBACK_CAUSES);

export function isFallbackCause(value: unknown): value is FallbackCause {
  return typeof value === "string" && CAUSES.has(value);
}

/** The runner's halt, as a fallback cause. Every HaltReason kind is a cause by name; this fails to compile when a new kind is not. */
export function fallbackCauseOfHalt(halt: HaltReason): FallbackCause {
  return halt.kind;
}

/** The continuation's reason text, as a fallback cause. The remote-watch reasons (remote_*) are one cause; anything unknown is "unknown". */
export function fallbackCauseOfContinuationReason(reason: string): FallbackCause {
  if (reason.startsWith("remote_")) return "remote_watch_failed";
  return isFallbackCause(reason) ? reason : "unknown";
}
