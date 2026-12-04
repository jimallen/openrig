import type { QitemId } from "./qitem-id.js";
import type { Instant, TimeText } from "./time-values.js";

export const INBOX_STATES = ["pending", "absorbed", "denied"] as const;
export type InboxState = (typeof INBOX_STATES)[number];

export interface InboxEntry {
  inboxId: string;
  destinationSession: string;
  senderSession: string;
  body: string;
  tags: string[] | null;
  /** OF-117: set on an entry served by a listing when its saved `tags` are not readable (read as null BECAUSE of that).
   *  Absorbing it, which copies the tags into a queue item, refuses instead (UnreadableRowError). */
  unreadable?: string[];
  urgency: string;
  tsDropped: string;
  state: InboxState;
  absorbedAt: string | null;
  absorbedQitemId: QitemId | null;
  deniedAt: string | null;
  deniedReason: string | null;
  auditPointer: string | null;
}

/** A stored inbox entry preserves its original time text, including legacy values. */
export type StoredInboxEntry = Omit<InboxEntry, "tsDropped" | "absorbedAt" | "deniedAt"> & {
  tsDropped: TimeText;
  absorbedAt: TimeText | null;
  deniedAt: TimeText | null;
};

export interface InboxDropRecord {
  inboxId: string;
  destinationSession: string;
  senderSession: string;
  body: string;
  tags: string[] | null;
  urgency: string;
  tsDropped: Instant;
  auditPointer: string | null;
  identityProvenance: string | null;
}

/** Mailbox records and the atomic claim that promotes or denies one entry. */
export interface InboxEntries {
  insertIfAbsent(entry: InboxDropRecord): boolean;
  getById(inboxId: string): StoredInboxEntry | null;
  listPending(destinationSession: string): StoredInboxEntry[];
  listForDestination(destinationSession: string, limit: number): StoredInboxEntry[];
  absorb(inboxId: string, receiverSession: string, identityProvenance: string | null): { entry: StoredInboxEntry; qitemId: QitemId };
  deny(inboxId: string, receiverSession: string, reason: string): StoredInboxEntry;
}
