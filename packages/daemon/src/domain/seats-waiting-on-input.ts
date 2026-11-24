// workspaces-neg — the seats stopped waiting on a person (a permission prompt, a question, any input request), and the seats whose
// launch is held short of ready (listed as blocked, which wins: the rig table's precedence).
//
// A seat in this state needs the human as much as a queue item addressed to them does, so the Feed (GET /api/attention)
// carries one action per seat. Which seats qualify is decided by THE rule the rig attention count already uses
// (`seatWaitsOnInput` in ps-projection): the arbitrated answer first, the hook store's fresh needs_input when the
// arbitrated answer is null. Pure: the caller supplies the seats and the two activity readers.
import { plainWords } from "./plain-words.js";
import { identityVerdictConfirmsSessionMissing, type NodeInventoryEntry } from "./types.js";
import type { AgentActivity } from "./agent-activity.js";
import type { ArbitratedSeatState } from "./activity-taxonomy.js";
import { arbitratedNeedsInputSignal, seatWaitsOnInput } from "./ps-projection.js";
import type { LogicalId } from "./logical-id.js";
import type { RigId } from "./rig-id.js";
import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";

export interface SeatWaitingOnInput {
  /** The seat's state as the rig table ranks it (verify-screen F1, CoS ruling: the Feed agrees with the table). A state the table
   *  ranks above needs-input wins, whatever the runtime reports: "failed" (startupStatus failed), "launch-blocked" (a launch held
   *  short of ready, workspaces-f4v), "attention-required" (lifecycle attention_required, or an identity verdict that downranks it),
   *  "held" (a non-running seat the daemon deliberately held, `heldReason` from a node.held event, workspaces-5pis — the rig
   *  attention count already counts it, seatNeedsAttention, so the Feed must list it too), "model-error" (a running Pi/OMP seat
   *  whose model requests keep failing, OF-286/workspaces-icgv — also counted by seatNeedsAttention, so also listed; above needs-input). */
  kind: "needs-input" | "failed" | "launch-blocked" | "attention-required" | "held" | "model-error";
  /** The daemon's latest launch error, verbatim (cause and fix); null when none was recorded or the kind is needs-input. */
  latestError: string | null;
  nodeId: NodeId;
  rigId: RigId;
  rigName: string;
  logicalId: LogicalId;
  sessionName: SessionName;
  runtime: string | null;
  /** True when the wait is a question put to the human (OF-278), not a permission or other input prompt. */
  question: boolean;
  reason: string;
  /** When the evidence that decided it was recorded; null when no source dated it. */
  since: string | null;
  /** Which source answered: the arbitrated seat state (with its rung) or the seat's own runtime hook. */
  decidedBy: string;
  attach: string | null;
}

export interface SeatInputReaders {
  arbitrated?: (sessionName: SessionName) => Pick<ArbitratedSeatState, "needsInput" | "needsInputEvidence" | "decidedBy" | "changedAt"> | null;
  hook?: (sessionName: SessionName, now: Date) => AgentActivity | null;
  /** OF-286 (workspaces-icgv): the model-error-loop flag for a running Pi/OMP seat, or null. Only `.line` is read, so this stays
   *  decoupled from seat-model-error-loop; the caller (attention route) supplies store.modelErrorLoopFor, which already guards runtime. */
  modelErrorLoop?: (sessionName: SessionName, runtime: string | null, now: Date) => { line: string } | null;
}

export function seatsWaitingOnInput(seats: readonly NodeInventoryEntry[], readers: SeatInputReaders, now: Date): SeatWaitingOnInput[] {
  const waiting: SeatWaitingOnInput[] = [];
  for (const seat of seats) {
    const session = seat.canonicalSessionName;
    if (!session) continue;
    const base = { nodeId: seat.nodeId, rigId: seat.rigId, rigName: seat.rigName, logicalId: seat.logicalId, sessionName: session, runtime: seat.runtime, attach: seat.tmuxAttachCommand ?? null };
    const ranked = tableStateAboveNeedsInput(seat);
    if (ranked === "not-listed") continue;
    if (ranked) {
      waiting.push({ ...base, kind: ranked.kind, latestError: seat.latestError, question: false, reason: ranked.reason, since: null, decidedBy: ranked.decidedBy });
      continue;
    }
    // OF-286 (workspaces-icgv): a running Pi/OMP seat looping on model errors is counted by seatNeedsAttention but is not a
    // not-running state (above) nor a needs-input prompt (below). It ranks above needs-input. Running guard mirrors ps-projection.ts.
    const loop = seat.sessionStatus === "running" ? readers.modelErrorLoop?.(session, seat.runtime, now) ?? null : null;
    if (loop) {
      waiting.push({ ...base, kind: "model-error", latestError: null, question: false, reason: loop.line, since: null, decidedBy: "the seat's model-error-loop detector (OF-286)" });
      continue;
    }
    const arbitrated = readers.arbitrated?.(session) ?? null;
    const signal = arbitratedNeedsInputSignal(arbitrated);
    const hook = readers.hook?.(session, now) ?? null;
    if (!seatWaitsOnInput(signal, hook)) continue;
    if (signal === true && arbitrated) {
      waiting.push({ ...base, kind: "needs-input", latestError: null, question: false, reason: arbitrated.needsInput.reason ?? "input required; no reason recorded", since: arbitrated.changedAt,
        decidedBy: `arbitrated seat state (${arbitrated.decidedBy ?? "no rung named"})` });
    } else if (hook) {
      waiting.push({ ...base, kind: "needs-input", latestError: null, question: hook.dialog === "question", reason: hook.reason || "needs input", since: hook.eventAt ?? hook.sampledAt ?? null,
        decidedBy: `the seat's runtime hook${hook.rawEvent ? ` ${hook.rawEvent}` : ""}` });
    }
  }
  return waiting;
}

/** The rig table's states that rank above needs-input, in its order (tui hydrate toAgentRow's status): a seat stopped on purpose
 *  (workspaces-7nh) reads "stopped", and one whose session is confirmed missing and detached reads "detached"; neither has anything
 *  to answer, so neither is listed. Then failed, launch-blocked, attention, and last (above needs-input) held. */
function tableStateAboveNeedsInput(seat: NodeInventoryEntry):
  | "not-listed" | { kind: "failed" | "launch-blocked" | "attention-required" | "held"; reason: string; decidedBy: string } | null {
  if (seat.intentionallyStopped === true) return "not-listed";
  const verdict = seat.identityVerdict ?? null;
  // A held seat is never dropped as detached: `heldReason` is why the daemon holds it, which the human must act on (it is
  // non-running, so its session can read missing/detached); it is listed below as "held". Only a non-held detached seat is dropped.
  if (seat.heldReason == null && identityVerdictConfirmsSessionMissing(verdict) && seat.sessionStatus === "detached" && seat.lifecycleState !== "attention_required") return "not-listed";
  if (seat.startupStatus === "failed") return { kind: "failed", reason: "the launch failed", decidedBy: "the seat's startup status (failed)" };
  if (seat.startupStatus === "attention_required") return { kind: "launch-blocked", reason: "the launch did not complete", decidedBy: "the seat's startup status (needs you)" };
  // workspaces-4qqc: these reasons are prose an operator reads (the Feed's summary, State and Decided-by lines), so they give
  // the state in words: attention_required as "needs you" (the TUI's word), a verdict and its reason through plainWords.
  // `kind` keeps the token.
  const downranked = verdict?.verdict === "mismatch" || (verdict?.verdict === "pane_missing" && verdict.reason !== "session_missing");
  if (seat.lifecycleState === "attention_required" || downranked) {
    return downranked
      ? { kind: "attention-required", reason: `its identity check reads ${plainWords(verdict.verdict)} (${verdict.reason ? plainWords(verdict.reason) : "no reason recorded"})`, decidedBy: "the seat's identity verdict" }
      : { kind: "attention-required", reason: "its lifecycle state says it needs you", decidedBy: "the seat's lifecycle state (needs you)" };
  }
  // Held ranks below the failure states (the rig table's order: failed/launch-blocked/attention outrank held) but above needs-input;
  // a held seat and a launch failure do not co-occur (held needs an unsuperseded node.held event; a failure has no supervening hold).
  if (seat.heldReason != null) return { kind: "held", reason: seat.heldReason, decidedBy: "the seat's held reason (a node.held event)" };
  return null;
}
