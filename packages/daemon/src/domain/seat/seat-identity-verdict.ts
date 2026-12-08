import type { NodeId } from "../node-id.js";
import type { Instant, TimeText } from "../time-values.js";

/**
 * OPR.0.4.3.19 — the liveness identity verdict for a managed seat.
 *
 * A THIRD axis, orthogonal to slice-15's `terminalActive` (tmux output
 * recency) and `hasAssignedWork` (queue-derived). It answers: does the process
 * currently in the seat's registered tmux pane match the seat we are reporting?
 * Computed by the periodic SeatIdentityReconciler from the pane PID/command vs
 * the registered `bindings.tmux_pane`, NEVER from queue/classifier/hook
 * heartbeats. Only `mismatch` and `pane_missing` down-rank a `running`
 * projection; `verified`, `binding_absent`, `tmux_unavailable` and
 * `process_table_unavailable` (the OS process table could not be read, so the
 * native proof is unknown; workspaces-o9o.67) and an absent verdict leave it
 * unchanged.
 */
export type SeatIdentityVerdictKind = "verified" | "mismatch" | "pane_missing" | "binding_absent" | "tmux_unavailable" | "process_table_unavailable";

export interface SeatIdentityVerdict {
  nodeId: NodeId;
  verdict: SeatIdentityVerdictKind;
  /** Which observation axis produced the verdict. Null for `verified`. */
  evidenceSource: "pane_process" | "tmux_session" | null;
  /** The specific reason for a non-verified verdict. Null for `verified`. */
  reason:
    | "process_identity_mismatch"
    | "process_identity_ambiguous"
    | "pane_ambiguous"
    | "pane_pid_gone"
    | "binding_pane_missing"
    | "session_missing"
    | "tmux_unavailable"
    | "process_table_unavailable"
    | null;
  evidence: {
    registeredPane: string | null;
    observedPid: number | null;
    observedCommand: string | null;
    matchedLayer: number | null;
  };
  sessionName: string | null;
  /** When the evidence was read (workspaces-pocg.15): an Instant a producer minted off its own clock (instantOf), or, read back, the text the
   *  store holds, verbatim (TimeText), so the served verdict keeps the stored spelling and a decision reads it as it always has (Date.parse). */
  observedAt: Instant | TimeText;
}

/** Only a confirmed missing session proves the seat is no longer running.
 * Callers must first gate the verdict to the current session and binding. */
export function identityVerdictConfirmsSessionMissing(verdict: Pick<SeatIdentityVerdict, "reason"> | null | undefined): boolean {
  return verdict?.reason === "session_missing";
}
