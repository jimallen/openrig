import type { QitemId } from "./qitem-id.js";
import type { StoredTime } from "./time-values.js";

/** A queue item's own facts as the waiting view reads them: who asked whom, its state, what it is blocked on, its deadline and
 *  when it was created. The times are as the store holds them (StoredTime: the Instant, read from canonical ISO or SQLite's UTC text,
 *  and the text). */
export interface WaitingItem {
  qitemId: QitemId;
  sourceSession: string;
  destinationSession: string;
  state: string;
  blockedOn: string | null;
  closureRequiredAt: StoredTime | null;
  tsCreated: StoredTime;
}

/**
 * The Queue aggregate's item reads (workspaces-m0u9, DDD review F001): the questions asked of one queue item that the
 * transition and wake ports do not answer. Implemented over the repository's own connection (assertQueuePortsShare).
 */
export interface QueueItems {
  /** The item's waiting facts; null when there is no such item. */
  waitingItemOf(qitemId: QitemId): WaitingItem | null;
  sharesConnectionWith(handle: unknown): boolean;
}
