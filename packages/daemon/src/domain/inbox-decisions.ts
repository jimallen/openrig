import type { StoredInboxEntry } from "./inbox-entries.js";
import type { QitemId } from "./qitem-id.js";

type InboxRefusal = { kind: "refuse"; code: string; message: string };
export type InboxAbsorptionDecision = InboxRefusal | { kind: "already_absorbed"; entry: StoredInboxEntry; qitemId: QitemId }
  | { kind: "absorb"; entry: StoredInboxEntry };
export type InboxDenialDecision = InboxRefusal | { kind: "deny"; entry: StoredInboxEntry };

/** A value-only decision on the inbox entry read in the claim snapshot. */
export function decideInboxAbsorption(facts: { inboxId: string; receiverSession: string; entry: StoredInboxEntry | null }): InboxAbsorptionDecision {
  const { inboxId, receiverSession, entry } = facts;
  if (!entry) return { kind: "refuse", code: "inbox_not_found", message: `inbox ${inboxId} not found` };
  if (entry.destinationSession !== receiverSession) return { kind: "refuse", code: "absorb_destination_mismatch", message: `inbox ${inboxId} is destined for ${entry.destinationSession}, not ${receiverSession}` };
  if (entry.state === "absorbed") return { kind: "already_absorbed", entry, qitemId: entry.absorbedQitemId! };
  if (entry.state === "denied") return { kind: "refuse", code: "inbox_already_denied", message: `inbox ${inboxId} was denied; cannot absorb` };
  return { kind: "absorb", entry };
}

/** The receiver, status and refusal are decided without I/O or callbacks. */
export function decideInboxDenial(facts: { inboxId: string; receiverSession: string; entry: StoredInboxEntry | null }): InboxDenialDecision {
  const { inboxId, receiverSession, entry } = facts;
  if (!entry) return { kind: "refuse", code: "inbox_not_found", message: `inbox ${inboxId} not found` };
  if (entry.destinationSession !== receiverSession) return { kind: "refuse", code: "deny_destination_mismatch", message: `inbox ${inboxId} is destined for ${entry.destinationSession}, not ${receiverSession}` };
  if (entry.state !== "pending") return { kind: "refuse", code: "inbox_not_pending", message: `inbox ${inboxId} is in state ${entry.state}; only pending entries can be denied` };
  return { kind: "deny", entry };
}
