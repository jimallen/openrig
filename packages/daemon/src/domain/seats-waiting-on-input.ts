// workspaces-neg — the seats stopped waiting on a person (a permission prompt, a question, any input request), and the seats whose
// launch is held short of ready (listed as blocked, which wins: the rig table's precedence).
//
// A seat in this state needs the human as much as a queue item addressed to them does, so the Feed (GET /api/attention)
// carries one action per seat. Which seats qualify is decided by THE rule the rig attention count already uses
// (`seatWaitsOnInput` in ps-projection): the arbitrated answer first, the hook store's fresh needs_input when the
// arbitrated answer is null. Pure: the caller supplies the seats and the two activity readers.
import { deriveSeatStatus, type SeatStatusName } from "./seat-status.js";
import type { NodeInventoryEntry } from "./types.js";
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
    // workspaces-0yz3: the order above needs-input is the seat's served status (seat-status.ts), the one rule the rig table also reads.
    // The model-error loop is read fresh here, with the same running guard the rule applies.
    const loop = seat.sessionStatus === "running" ? readers.modelErrorLoop?.(session, seat.runtime, now) ?? null : null;
    const ranked = deriveSeatStatus(seat, { modelErrorLoop: loop });
    const kind = FEED_KIND[ranked.status];
    // A seat the daemon holds is never dropped (the human must act on it: workspaces-5pis), whatever its session or launch reads: where the status has its
    // own Feed kind that kind is used, otherwise the seat is listed as held with its held reason. The one exception is a seat stopped on purpose (the
    // table's order, as at the base). The held guard of the table's status (seat-status.ts) is unchanged: it decides the table, not the Feed's list.
    if (seat.heldReason != null && ranked.status !== "stopped" && (kind === undefined || kind === "not-listed")) {
      waiting.push({ ...base, kind: "held", latestError: seat.latestError, question: false, reason: seat.heldReason, since: null, decidedBy: "the seat's held reason (a node.held event)" });
      continue;
    }
    if (kind === "not-listed") continue;
    if (kind) {
      waiting.push({ ...base, kind, latestError: kind === "model-error" ? null : seat.latestError, question: false, reason: ranked.reason, since: null, decidedBy: ranked.decidedBy });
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

/** The statuses the Feed lists above needs-input, as its kinds; a status absent here is decided below (needs-input) or not a Feed row. */
const FEED_KIND: Partial<Record<SeatStatusName, SeatWaitingOnInput["kind"] | "not-listed">> = {
  stopped: "not-listed", detached: "not-listed",
  failed: "failed", launch_blocked: "launch-blocked", attention_required: "attention-required", held: "held", model_error: "model-error",
};
