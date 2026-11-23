// The SQLite adapter of the rig event log port (domain/rig-event-log.ts): the SQL and the snake_case row of the `events` table.

import type Database from "better-sqlite3";
import type { RigEvent, PersistedEvent } from "../domain/types.js";
import type { RigId } from "../domain/rig-id.js";
import type { NodeId } from "../domain/node-id.js";
import type { RigEventLog, StoredEvent } from "../domain/rig-event-log.js";

interface EventRow {
  seq: number;
  rig_id: RigId | null;
  node_id: NodeId | null;
  type: string;
  payload: string;
  created_at: string;
}

const toStored = (row: EventRow): StoredEvent => ({
  seq: row.seq,
  rigId: row.rig_id,
  nodeId: row.node_id,
  type: row.type,
  payload: row.payload,
  createdAt: row.created_at,
});

/**
 * Append one event row on `db` and return it with the seq and time the log gave it. For ANOTHER ADAPTER that must commit an event together with its
 * own aggregate's write: call it inside that adapter's transaction, on the connection the transaction is on (the pocg.9 composition rule: adapter to
 * adapter, not a port method). The caller tells subscribers after the commit. SqliteRigEventLog.append is this, as its own atomic write.
 */
export function appendEventInTransaction(db: Database.Database, event: RigEvent): PersistedEvent {
  const rigId = "rigId" in event ? (event as { rigId: RigId }).rigId : null;
  const nodeId = "nodeId" in event ? event.nodeId : null;
  const result = db
    .prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, ?, ?)")
    .run(rigId, nodeId, event.type, JSON.stringify(event));
  const seq = Number(result.lastInsertRowid);
  const row = db.prepare("SELECT created_at FROM events WHERE seq = ?").get(seq) as { created_at: string };
  return { ...event, seq, createdAt: row.created_at };
}

export class SqliteRigEventLog implements RigEventLog {
  constructor(private readonly db: Database.Database) {}

  append(event: RigEvent): PersistedEvent {
    return appendEventInTransaction(this.db, event);
  }

  eventsAfter(seq: number): StoredEvent[] {
    const rows = this.db
      .prepare("SELECT seq, rig_id, node_id, type, payload, created_at FROM events WHERE seq > ? ORDER BY seq")
      .all(seq) as EventRow[];
    return rows.map(toStored);
  }

  eventsForRigAfter(rigId: RigId, seq: number): StoredEvent[] {
    const rows = this.db
      .prepare("SELECT seq, rig_id, node_id, type, payload, created_at FROM events WHERE rig_id = ? AND seq > ? ORDER BY seq")
      .all(rigId, seq) as EventRow[];
    return rows.map(toStored);
  }

  latestSeq(): number {
    const row = this.db.prepare("SELECT MAX(seq) AS seq FROM events").get() as { seq: number | null };
    return row.seq ?? 0;
  }

  /** TRANSITIONAL (see RigEventLog.sharesConnectionWith). */
  sharesConnectionWith(handle: object): boolean {
    return handle === this.db;
  }
}
