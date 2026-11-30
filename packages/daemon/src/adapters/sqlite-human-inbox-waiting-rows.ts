import type Database from "better-sqlite3";
import { LOCAL_HUMAN_INBOX_ADDRESS } from "../domain/gateway/destination-resolver.js";
import type { QitemId } from "../domain/qitem-id.js";
import { registerStoredInstantMs } from "../domain/sqlite-time.js";
import type { InboxWaitingRows } from "../domain/health/human-inbox-waiting-health.js";

/** Open rows that wait on the inbox: `pending` addressed to it, or `blocked` on it. SELECT only. */
export function sqliteInboxWaitingRows(db: Database.Database): InboxWaitingRows {
  registerStoredInstantMs(db);
  const stmt = db.prepare(
    "SELECT qitem_id, CASE WHEN state = 'pending' THEN ts_created ELSE ts_updated END AS since FROM queue_items " +
    "WHERE (state = 'pending' AND destination_session = ?) OR (state = 'blocked' AND blocked_on = ?) ORDER BY stored_instant_ms(ts_created) ASC NULLS FIRST, qitem_id ASC",
  );
  return () => (stmt.all(LOCAL_HUMAN_INBOX_ADDRESS, LOCAL_HUMAN_INBOX_ADDRESS) as Array<{ qitem_id: QitemId; since: string }>)
    .map((r) => ({ qitemId: r.qitem_id, since: r.since }));
}
