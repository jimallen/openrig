import type Database from "better-sqlite3";
import { qitemId as mintQitemId, type QitemId } from "../domain/qitem-id.js";
import type { QueueItems, WaitingItem } from "../domain/queue-items.js";
import { storedMomentOf } from "../domain/time-values.js";

/** The queue item reads over queue_items (workspaces-m0u9): the narrow row the waiting view reads, moved here from the domain. */
export class SqliteQueueItems implements QueueItems {
  constructor(private readonly db: Database.Database) {}

  sharesConnectionWith(handle: unknown): boolean {
    return handle === this.db;
  }

  waitingItemOf(qitemId: QitemId): WaitingItem | null {
    const row = this.db.prepare(`SELECT qitem_id, source_session, destination_session, state, blocked_on, closure_required_at, ts_created
      FROM queue_items WHERE qitem_id = ?`).get(qitemId) as {
      qitem_id: string; source_session: string; destination_session: string; state: string; blocked_on: string | null; closure_required_at: string | null; ts_created: string;
    } | undefined;
    if (!row) return null;
    return {
      qitemId: mintQitemId(row.qitem_id), sourceSession: row.source_session, destinationSession: row.destination_session, state: row.state,
      blockedOn: row.blocked_on, closureRequiredAt: row.closure_required_at === null ? null : storedMomentOf(row.closure_required_at),
      tsCreated: storedMomentOf(row.ts_created),
    };
  }
}
