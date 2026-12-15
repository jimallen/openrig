// workspaces-6oe5x (F516): pure domain decider for retiring-occupant message hand-over.
// Owns message-class eligibility (content/nudge vs lifecycle/command), hand-over cutoff validation,
// deterministic carry-row planning (idempotency + redelivery label), and open-row nonce reissue selection.
import { OutboxHandlerError } from "../outbox-handler.js";
import { storedTimeOf, type Instant, type StoredTime } from "../time-values.js";
import { carryIdOf, MESSAGE_LANES, redeliveryLabel, type MessageAcceptInput } from "./message-store.js";
import { messageId, type MessageId } from "./ports.js";

export interface RetiringTakenCandidate {
  readonly id: string;
  readonly sender: string;
  readonly body: string;
  readonly gateAt: string;
  readonly messageClass: string | null;
  readonly auditPointer: string | null;
}

export interface RetiringAttemptedCandidate {
  readonly id: string;
  readonly messageClass: string | null;
}

export interface PlannedCarryRow {
  readonly accept: MessageAcceptInput;
  readonly originalId: MessageId;
  readonly gateRecordedAt: StoredTime;
}

export interface RetiringOccupantHandOverPlan {
  readonly carries: readonly PlannedCarryRow[];
  readonly reissueIds: readonly MessageId[];
}

/** Content and nudges carry across a retiring occupant's hand-over; lifecycle and command rows stay with their occupant. */
export function isHandOverEligibleClass(messageClass: string | null): boolean {
  return messageClass === null || messageClass === "content" || messageClass === "nudge";
}

/** Validate `sinceIso` and select eligible received rows taken at or after the hand-over cutoff. */
export function filterTakenSince(rows: readonly RetiringTakenCandidate[], sinceIso: Instant): RetiringTakenCandidate[] {
  const sinceMs = Date.parse(sinceIso);
  if (!Number.isFinite(sinceMs)) {
    throw new OutboxHandlerError("invalid_hand_over_since", `The hand-over time "${sinceIso}" is not a time.`);
  }
  return rows.filter((row) => isHandOverEligibleClass(row.messageClass) && Date.parse(row.gateAt) >= sinceMs);
}

/** Plan carry rows and open attempted-row nonce reissues for a retiring occupant's hand-over. */
export function planRetiringOccupantHandOver(input: {
  readonly seat: string;
  readonly sinceIso: Instant;
  readonly retiringTag: string;
  readonly taken: readonly RetiringTakenCandidate[];
  readonly attempted: readonly RetiringAttemptedCandidate[];
  readonly carryExists: (id: MessageId) => boolean;
}): RetiringOccupantHandOverPlan {
  const eligibleTaken = filterTakenSince(input.taken, input.sinceIso);
  const carries: PlannedCarryRow[] = [];
  for (const row of eligibleTaken) {
    const id = carryIdOf(row.id, input.retiringTag);
    if (input.carryExists(id)) continue;
    carries.push({
      accept: {
        id,
        seat: input.seat,
        sender: row.sender,
        body: `${redeliveryLabel(row.id, row.gateAt)}\n${row.body}`,
        messageClass: row.messageClass === "nudge" ? "nudge" : "content",
        lane: MESSAGE_LANES.content,
        ...(row.auditPointer ? { auditPointer: row.auditPointer } : {}),
      },
      originalId: messageId(row.id),
      gateRecordedAt: storedTimeOf(row.gateAt),
    });
  }
  const reissueIds = input.attempted
    .filter((row) => isHandOverEligibleClass(row.messageClass))
    .map((row) => messageId(row.id));
  return { carries, reissueIds };
}
