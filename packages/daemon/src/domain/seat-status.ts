// workspaces-0yz3: THE rule for a seat's table status. One pure function of the node inventory entry, so the rig table, the Feed
// (seats-waiting-on-input.ts) and any other reader take the same answer instead of keeping their own copy of the ladder. Before this
// the ladder lived in the TUI (hydrate.ts toAgentRow), the Feed kept a second copy that named the TUI as its authority, and the
// attention count a third (a boolean). The order below is the rig table's, unchanged, with one step the table never had: a running
// Pi/OMP seat looping on model errors (OF-286) ranks above needs-input, where the Feed already put it (build-arch, 2026-11-26).
//
// The activity rungs (needs-input, working, idle) read the entry's already-lifted `activityState` (the OF-34 background-job lift in
// node-inventory.ts), never the raw oracle, so this cannot disagree with what NOW and the parked diagnosis read.
import { identityVerdictConfirmsSessionMissing, type NodeInventoryEntry, type SeatIdentityVerdict } from "./types.js";
import { plainWords } from "./plain-words.js";
import type { AgentActivity } from "./agent-activity.js";

/** The seat's status, closed. `not_running` is a session that is neither running nor ready (the entry's own `sessionStatus` says which). */
export type SeatStatusName =
  | "stopped" | "held" | "detached" | "failed" | "launch_blocked" | "attention_required"
  | "model_error" | "needs_input" | "active" | "idle" | "unknown" | "not_running";

export interface SeatStatus {
  status: SeatStatusName;
  /** The cause in words an operator reads; never a store's own text. */
  reason: string;
  /** Which fact decided it. */
  decidedBy: string;
}

export interface SeatStatusInput {
  /** The model-error-loop flag, when the caller reads it fresh; defaults to the entry's own `modelErrorLoop`. Only `.line` is read. */
  modelErrorLoop?: { line: string } | null;
}

/** What the rule reads of an entry: a structural slice, so a caller needs no more of the entry than these fields. */
export interface SeatStatusFields extends Pick<NodeInventoryEntry,
  "sessionStatus" | "startupStatus" | "storedStartupStatus" | "lifecycleState" | "heldReason" | "intentionallyStopped" | "activityState" | "terminalActive"> {
  identityVerdict?: Pick<SeatIdentityVerdict, "verdict" | "reason"> | null;
  agentActivity?: Pick<AgentActivity, "state" | "reason"> | null;
  modelErrorLoop?: { line: string } | null;
}

const of = (status: SeatStatusName, reason: string, decidedBy: string): SeatStatus => ({ status, reason, decidedBy });

export function deriveSeatStatus(seat: SeatStatusFields, input: SeatStatusInput = {}): SeatStatus {
  const verdict = seat.identityVerdict ?? null;
  // The launch result as recorded, not the identity down-rank of a running seat (workspaces-k3qe).
  const recorded = seat.storedStartupStatus !== undefined ? seat.storedStartupStatus : seat.startupStatus;
  const launchBlocked = recorded === "attention_required";
  if (seat.intentionallyStopped === true) return of("stopped", "stopped on purpose", "the seat's intentional-stop mark");
  const held = seat.heldReason != null && seat.startupStatus !== "failed" && !launchBlocked
    && seat.sessionStatus !== "failed" && seat.sessionStatus !== "stopped";
  if (held) return of("held", seat.heldReason as string, "the seat's held reason (a node.held event)");
  if (verdict && identityVerdictConfirmsSessionMissing(verdict) && seat.sessionStatus === "detached" && seat.lifecycleState !== "attention_required") {
    return of("detached", "its session is confirmed missing", "the seat's identity verdict");
  }
  if (seat.startupStatus === "failed") return of("failed", "the launch failed", "the seat's startup status (failed)");
  if (launchBlocked) return of("launch_blocked", "the launch did not complete", "the seat's startup status (needs you)");
  const downranked = verdict?.verdict === "mismatch" || (verdict?.verdict === "pane_missing" && verdict.reason !== "session_missing");
  if (seat.lifecycleState === "attention_required" || downranked) {
    return downranked && verdict
      ? of("attention_required", `its identity check reads ${plainWords(verdict.verdict)} (${verdict.reason ? plainWords(verdict.reason) : "no reason recorded"})`, "the seat's identity verdict")
      : of("attention_required", "its lifecycle state says it needs you", "the seat's lifecycle state (needs you)");
  }
  const loop = seat.sessionStatus === "running" ? (input.modelErrorLoop !== undefined ? input.modelErrorLoop : seat.modelErrorLoop ?? null) : null;
  if (loop) return of("model_error", loop.line, "the seat's model-error-loop detector (OF-286)");
  if (seat.activityState?.display === "needs-input" || seat.agentActivity?.state === "needs_input") {
    return of("needs_input", seat.activityState?.needsInput?.reason ?? seat.agentActivity?.reason ?? "input required; no reason recorded",
      seat.activityState?.display === "needs-input" ? "the arbitrated seat state" : "the seat's runtime hook");
  }
  if (seat.sessionStatus === "running" || seat.sessionStatus === "ready") {
    const display = seat.activityState?.display;
    if (display === "working") return of("active", "working", "the arbitrated seat state");
    if (display === "idle") return of("idle", "idle", "the arbitrated seat state");
    if (seat.terminalActive === true || (seat.terminalActive == null && seat.agentActivity?.state === "running")) return of("active", "its pane is active", "the pane activity signal");
    if (seat.terminalActive === false || seat.agentActivity?.state === "idle") return of("idle", "its pane is quiet", "the pane activity signal");
    return of("unknown", "no evidence of what the seat is doing", "no activity signal");
  }
  return of("not_running", `its session is ${seat.sessionStatus ?? "unknown"}`, "the seat's session status");
}
