import type { StoredInboxEntry } from "./inbox-entries.js";
import type { QitemId } from "./qitem-id.js";

const MAX_INBOX_SUMMARY_LENGTH = 140;

export interface AbsorbedQueueItemSpec {
  readonly sourceSession: string;
  readonly destinationSession: string;
  readonly body: string;
  readonly tags: string[] | undefined;
  readonly priority: "critical" | "urgent" | "routine";
  readonly summary: string;
  readonly evidenceRef: string;
}

interface InboxRefusal { kind: "refuse"; code: string; message: string }
export type InboxAbsorptionDecision = InboxRefusal | { kind: "already_absorbed"; entry: StoredInboxEntry; qitemId: QitemId }
  | { kind: "absorb"; entry: StoredInboxEntry; queueItem: AbsorbedQueueItemSpec };
export type InboxDenialDecision = InboxRefusal | { kind: "deny"; entry: StoredInboxEntry };

function inboxAbsorbSummary(entry: Pick<StoredInboxEntry, "senderSession" | "body">): string {
  const trimmed = entry.body.replace(/\s+/g, " ").trim();
  if (!trimmed) return `Inbox from ${entry.senderSession} (empty message)`;
  const prefix = `Inbox from ${entry.senderSession}: `;
  const budget = Math.max(16, MAX_INBOX_SUMMARY_LENGTH - prefix.length);
  const excerpt = trimmed.length <= budget ? trimmed : `${trimmed.slice(0, Math.max(1, budget - 1)).trimEnd()}…`;
  return `${prefix}${excerpt}`;
}

function inboxAbsorbEvidenceRef(entry: Pick<StoredInboxEntry, "inboxId">): string {
  return `inbox:${entry.inboxId}`;
}

/** A value-only decision on the inbox entry read in the claim snapshot. */
export function decideInboxAbsorption(facts: { inboxId: string; receiverSession: string; entry: StoredInboxEntry | null }): InboxAbsorptionDecision {
  const { inboxId, receiverSession, entry } = facts;
  if (!entry) return { kind: "refuse", code: "inbox_not_found", message: `inbox ${inboxId} not found` };
  if (entry.destinationSession !== receiverSession) return { kind: "refuse", code: "absorb_destination_mismatch", message: `inbox ${inboxId} is destined for ${entry.destinationSession}, not ${receiverSession}` };
  if (entry.state === "absorbed") {
    if (entry.absorbedQitemId === null) {
      throw new Error(`inbox ${inboxId} is absorbed without absorbedQitemId`);
    }
    return { kind: "already_absorbed", entry, qitemId: entry.absorbedQitemId };
  }
  if (entry.state === "denied") return { kind: "refuse", code: "inbox_already_denied", message: `inbox ${inboxId} was denied; cannot absorb` };
  const priority = entry.urgency === "critical" ? "critical" : entry.urgency === "urgent" ? "urgent" : "routine";
  return {
    kind: "absorb",
    entry,
    queueItem: {
      sourceSession: entry.senderSession,
      destinationSession: entry.destinationSession,
      body: entry.body,
      tags: entry.tags ?? undefined,
      priority,
      summary: inboxAbsorbSummary(entry),
      evidenceRef: inboxAbsorbEvidenceRef(entry),
    },
  };
}

/** The receiver, status and refusal are decided without I/O or callbacks. */
export function decideInboxDenial(facts: { inboxId: string; receiverSession: string; entry: StoredInboxEntry | null }): InboxDenialDecision {
  const { inboxId, receiverSession, entry } = facts;
  if (!entry) return { kind: "refuse", code: "inbox_not_found", message: `inbox ${inboxId} not found` };
  if (entry.destinationSession !== receiverSession) return { kind: "refuse", code: "deny_destination_mismatch", message: `inbox ${inboxId} is destined for ${entry.destinationSession}, not ${receiverSession}` };
  if (entry.state !== "pending") return { kind: "refuse", code: "inbox_not_pending", message: `inbox ${inboxId} is in state ${entry.state}; only pending entries can be denied` };
  return { kind: "deny", entry };
}
