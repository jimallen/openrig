// workspaces-neg — the seats stopped waiting on a person (a permission prompt, a question, any input request), and the seats whose
// launch is held short of ready (listed as blocked, which wins: the rig table's precedence).
//
// A seat in this state needs the human as much as a queue item addressed to them does, so the Feed (GET /api/attention)
// carries one action per seat. Which seats are listed, and as what, is seatAttention (seat-status.ts, workspaces-yt0e), the one rule
// the rig attention count also calls: the seat's served status above needs-input, the held override, and below them whether the seat
// waits on input (`seatWaitsOnInput` in seat-status.ts: the arbitrated answer first, the hook store's fresh needs_input when the
// arbitrated answer is null). This module adds only what is its own: a seat with no session name has no address and is not listed
// (the count still counts it), and each row's reason, time and deciding fact. Pure: the caller supplies the seats and the readers.
import { arbitratedNeedsInputSignal, seatAttention, seatWaitsOnInput, type SeatAttentionKind } from "./seat-status.js";
import type { NodeInventoryEntry } from "./node-inventory-types.js";
import type { AgentActivity } from "./agent-activity.js";
import type { ArbitratedSeatState } from "./activity-taxonomy.js";
import type { LogicalId } from "./logical-id.js";
import type { RigId } from "./rig-id.js";
import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";

export interface SeatWaitingOnInput {
  /** The seat's state as the rig table ranks it (verify-screen F1, CoS ruling: the Feed agrees with the table). A state the table
   *  ranks above needs-input wins, whatever the runtime reports: "failed" (startupStatus failed), "launch-blocked" (a launch held
   *  short of ready, workspaces-f4v), "attention-required" (lifecycle attention_required, or an identity verdict that downranks it),
   *  "held" (a non-running seat the daemon deliberately held, `heldReason` from a node.held event, workspaces-5pis), "model-error"
   *  (a running Pi/OMP seat whose model requests keep failing, OF-286/workspaces-icgv; above needs-input). The kinds are
   *  seatAttention's (seat-status.ts), the rule the rig attention count also calls. */
  kind: SeatAttentionKind;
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
  arbitrated?: ((sessionName: SessionName) => Pick<ArbitratedSeatState, "needsInput" | "needsInputEvidence" | "decidedBy" | "changedAt"> | null) | undefined;
  hook?: ((sessionName: SessionName, now: Date) => AgentActivity | null) | undefined;
  /** OF-286 (workspaces-icgv): the model-error-loop flag for a running Pi/OMP seat, or null. Only `.line` is read, so this stays
   *  decoupled from seat-model-error-loop; the caller (attention route) supplies store.modelErrorLoopFor, which already guards runtime. */
  modelErrorLoop?: ((sessionName: SessionName, runtime: string | null, now: Date) => { line: string } | null) | undefined;
}

export function seatsWaitingOnInput(seats: readonly NodeInventoryEntry[], readers: SeatInputReaders, now: Date): SeatWaitingOnInput[] {
  const waiting: SeatWaitingOnInput[] = [];
  for (const seat of seats) {
    const session = seat.canonicalSessionName;
    if (!session) continue;
    const base = { nodeId: seat.nodeId, rigId: seat.rigId, rigName: seat.rigName, logicalId: seat.logicalId, sessionName: session, runtime: seat.runtime, attach: seat.tmuxAttachCommand ?? null };
    // workspaces-yt0e: which seats are listed, and as what, is seatAttention (seat-status.ts), the one rule the rig attention count also calls.
    // The model-error loop is read fresh here, with the same running guard the status applies; the input readers only when no status above
    // needs-input decides.
    const loop = seat.sessionStatus === "running" ? readers.modelErrorLoop?.(session, seat.runtime, now) ?? null : null;
    // Read once, and only when asked: the needs-input row below reuses what the rule read.
    let read: { arbitrated: ReturnType<NonNullable<SeatInputReaders["arbitrated"]>>; signal: boolean | null; hook: AgentActivity | null } | null = null;
    const inputs = () => {
      if (!read) {
        const arbitrated = readers.arbitrated?.(session) ?? null;
        read = { arbitrated, signal: arbitratedNeedsInputSignal(arbitrated), hook: readers.hook?.(session, now) ?? null };
      }
      return read;
    };
    const attention = seatAttention(seat, { modelErrorLoop: loop, waitsOnInput: () => seatWaitsOnInput(inputs().signal, inputs().hook) });
    if (!attention) continue;
    if (attention.kind !== "needs-input") {
      waiting.push({ ...base, kind: attention.kind, latestError: attention.kind === "model-error" ? null : seat.latestError, question: false, reason: attention.reason, since: null, decidedBy: attention.decidedBy });
      continue;
    }
    const { arbitrated, signal, hook } = inputs();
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
