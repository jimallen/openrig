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

/** The seat's status, closed. `not_running` is a seat whose session is not running (the entry's own `sessionStatus` says what it is). */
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
  // workspaces-6lsc: no session word is compared here. The exclusions this guard had for a "failed" or "stopped" session never fired: neither is
  // a session value (SESSION_STATUSES, session-status.ts).
  const held = seat.heldReason != null && seat.startupStatus !== "failed" && !launchBlocked;
  if (held) return of("held", seat.heldReason as string, "the seat's held reason (a node.held event)");
  if (verdict && identityVerdictConfirmsSessionMissing(verdict) && seat.sessionStatus === "detached" && seat.lifecycleState !== "attention_required") {
    return of("detached", "its session is confirmed missing", "the seat's identity verdict");
  }
  if (seat.startupStatus === "failed") return of("failed", "the launch failed", "the seat's startup status (failed)");
  if (launchBlocked) return of("launch_blocked", "the launch did not complete", "the seat's startup status (needs you)");
  // workspaces-4yvf: the identity verdict down-ranks only a RUNNING seat, as deriveNodeLifecycleState and the entry's startupStatus do
  // (identityVerdictDownranksRunning, node-inventory.ts). A verdict left applicable after the session stopped running is no reason to call the
  // seat: it reads its session. (A running seat confirmed missing is served "detached" by the inventory, so the reason test only keeps a
  // structural caller's session_missing out.)
  const downranked = seat.sessionStatus === "running"
    && (verdict?.verdict === "mismatch" || (verdict?.verdict === "pane_missing" && verdict.reason !== "session_missing"));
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
  // workspaces-6lsc: a seat is live only while its session is "running", the inventory's one rule (deriveNodeLifecycleState, the startup
  // down-rank, deriveHeldReason). "ready" is not a session value; "idle" has no writer and a launch commits "unknown" only inside its own
  // transaction, so either is a legacy row, and the table shows its word (not_running renders the session status).
  if (seat.sessionStatus === "running") {
    const display = seat.activityState?.display;
    if (display === "working") return of("active", "working", "the arbitrated seat state");
    if (display === "idle") return of("idle", "idle", "the arbitrated seat state");
    if (seat.terminalActive === true || (seat.terminalActive == null && seat.agentActivity?.state === "running")) return of("active", "its pane is active", "the pane activity signal");
    if (seat.terminalActive === false || seat.agentActivity?.state === "idle") return of("idle", "its pane is quiet", "the pane activity signal");
    return of("unknown", "no evidence of what the seat is doing", "no activity signal");
  }
  return of("not_running", `its session is ${seat.sessionStatus ?? "unknown"}`, "the seat's session status");
}

/** The kinds of a seat that needs a person: the Feed's seat rows (GET /api/attention) and the rig attention count (ps-projection). */
export type SeatAttentionKind = "needs-input" | "failed" | "launch-blocked" | "attention-required" | "held" | "model-error";

/** A kind decided by the served status carries its reason and deciding fact; needs-input carries none, since its evidence (the arbitrated
 *  state or the hook) is the caller's. */
export type SeatAttention =
  | { kind: Exclude<SeatAttentionKind, "needs-input">; reason: string; decidedBy: string }
  | { kind: "needs-input" };

export interface SeatAttentionFacts {
  /** The model-error-loop flag, read with the same running guard the status applies; null when none. */
  modelErrorLoop: { line: string } | null;
  /** Whether the seat is stopped waiting on a person (ps-projection seatWaitsOnInput). Read only when no status above needs-input decides. */
  waitsOnInput: () => boolean;
}

/** The statuses ranked above needs-input that need a person, as their kinds; "not-listed" statuses never do, whatever else the seat carries. */
const ATTENTION_KIND: Partial<Record<SeatStatusName, Exclude<SeatAttentionKind, "needs-input"> | "not-listed">> = {
  stopped: "not-listed", detached: "not-listed",
  failed: "failed", launch_blocked: "launch-blocked", attention_required: "attention-required", held: "held", model_error: "model-error",
};

/**
 * workspaces-yt0e: THE rule for "this seat needs a person", one function the Feed's seat rows and the rig attention count both call, so the
 * count is the Feed's rows by construction (the Feed alone also needs a session name to address a row). It reads the served status above:
 * - a status ranked above needs-input that needs a person is that kind;
 * - a seat the daemon holds is held whatever else it reads (workspaces-5pis: a held seat whose status reads detached is still held), except one
 *   stopped on purpose; the held guard of the status itself is unchanged, it decides the table;
 * - a seat stopped on purpose or confirmed missing (detached) needs no one, whatever its launch, input or error record says;
 * - otherwise it needs a person only when it waits on input.
 * A recorded launch error alone is not attention: it is served only while the launch is not ready, and a failed or blocked launch is already
 * its own kind.
 */
export function seatAttention(seat: SeatStatusFields, facts: SeatAttentionFacts): SeatAttention | null {
  const ranked = deriveSeatStatus(seat, { modelErrorLoop: facts.modelErrorLoop });
  const kind = ATTENTION_KIND[ranked.status];
  if (seat.heldReason != null && ranked.status !== "stopped" && (kind === undefined || kind === "not-listed")) {
    return { kind: "held", reason: seat.heldReason, decidedBy: "the seat's held reason (a node.held event)" };
  }
  if (kind === "not-listed") return null;
  if (kind) return { kind, reason: ranked.reason, decidedBy: ranked.decidedBy };
  return facts.waitsOnInput() ? { kind: "needs-input" } : null;
}
