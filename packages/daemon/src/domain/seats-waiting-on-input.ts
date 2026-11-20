// workspaces-neg — the seats stopped waiting on a person (a permission prompt, a question, any input request), and the seats whose
// launch is held short of ready (listed as blocked, which wins: the rig table's precedence).
//
// A seat in this state needs the human as much as a queue item addressed to them does, so the Feed (GET /api/attention)
// carries one action per seat. Which seats qualify is decided by THE rule the rig attention count already uses
// (`seatWaitsOnInput` in ps-projection): the arbitrated answer first, the hook store's fresh needs_input when the
// arbitrated answer is null. Pure: the caller supplies the seats and the two activity readers.
import type { AgentActivity, NodeInventoryEntry } from "./types.js";
import type { ArbitratedSeatState } from "./activity-taxonomy.js";
import { arbitratedNeedsInputSignal, seatWaitsOnInput } from "./ps-projection.js";

export interface SeatWaitingOnInput {
  /** "launch-blocked" wins over needs-input (workspaces-f4v's precedence, verify-screen F1): a launch held short of ready is what
   *  needs the human, whatever its runtime reports, and the rig table and seat detail say "blocked" for it. */
  kind: "needs-input" | "launch-blocked";
  /** The daemon's latest launch error, verbatim (cause and fix); null when none was recorded. Launch-blocked seats only. */
  latestError: string | null;
  nodeId: string;
  rigId: string;
  rigName: string;
  logicalId: string;
  sessionName: string;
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
  arbitrated?: (sessionName: string) => Pick<ArbitratedSeatState, "needsInput" | "needsInputEvidence" | "decidedBy" | "changedAt"> | null;
  hook?: (sessionName: string, now: Date) => AgentActivity | null;
}

export function seatsWaitingOnInput(seats: readonly NodeInventoryEntry[], readers: SeatInputReaders, now: Date): SeatWaitingOnInput[] {
  const waiting: SeatWaitingOnInput[] = [];
  for (const seat of seats) {
    const session = seat.canonicalSessionName;
    if (!session) continue;
    const base = { nodeId: seat.nodeId, rigId: seat.rigId, rigName: seat.rigName, logicalId: seat.logicalId, sessionName: session, runtime: seat.runtime, attach: seat.tmuxAttachCommand ?? null };
    if (seat.startupStatus === "attention_required") {
      waiting.push({ ...base, kind: "launch-blocked", latestError: seat.latestError, question: false, reason: "the launch did not complete", since: null,
        decidedBy: "the seat's startup status (attention_required)" });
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
