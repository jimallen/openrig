// The SQLite adapter of the rig event log port (domain/rig-event-log.ts): the SQL and the snake_case row of the `events` table.

import type Database from "better-sqlite3";
import type { RigEvent, PersistedEvent } from "../domain/types.js";
import type { RigId } from "../domain/rig-id.js";
import type { NodeId } from "../domain/node-id.js";
import type { EventBus } from "../domain/event-bus.js";
import type { RigEventLog, StoredEvent } from "../domain/rig-event-log.js";
import { storedTimeOf, type Instant, type StoredTime } from "../domain/time-values.js";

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
  createdAt: storedTimeOf(row.created_at),
});

/**
 * The `type IN (…)` list, written into the SQL as literals in the caller's order: the 084 partial indexes (idx_events_startup_node_seq,
 * idx_events_restore_rig_seq, idx_events_restore_seq) are chosen only when the query's own WHERE names their type list, and SQLite never
 * matches a bound parameter to a partial index's condition. Only event type names can be written this way (dot-separated lower-case
 * words), so no caller text reaches the SQL; an empty list would be an SQL error, so a read by type names at least one.
 */
const EVENT_TYPE_NAME = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/;
const typeList = (types: readonly string[]): string => {
  if (types.length === 0) throw new Error("SqliteRigEventLog: a read by type names at least one type");
  for (const type of types) if (!EVENT_TYPE_NAME.test(type)) throw new Error(`SqliteRigEventLog: not an event type name: ${JSON.stringify(type)}`);
  return types.map((type) => `'${type}'`).join(",");
};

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

const eventLogDbs = new WeakMap<RigEventLog, Database.Database>();

export function sqliteDbForEventLog(log: RigEventLog): Database.Database | undefined {
  return eventLogDbs.get(log);
}

export interface SqliteEventLogConnection {
  sharesConnectionWith(handle: unknown): boolean;
  isConnectionSharedBy(peer: { sharesConnectionWith(handle: unknown): boolean }): boolean;
}

const UNBOUND_EVENT_LOG_CONNECTION: SqliteEventLogConnection = Object.freeze({
  sharesConnectionWith: (): boolean => false,
  isConnectionSharedBy: (): boolean => false,
});

function boundEventLogConnection(db: Database.Database): SqliteEventLogConnection {
  return {
    sharesConnectionWith: (handle: unknown): boolean => handle === db,
    isConnectionSharedBy: (peer: { sharesConnectionWith(handle: unknown): boolean }): boolean => peer.sharesConnectionWith(db),
  };
}

/** Adapter-edge connection identity for a RigEventLog (workspaces-pocg.9 S32). Unknown/non-SQLite logs fail closed in both directions. */
export function sqliteConnectionForEventLog(log: RigEventLog): SqliteEventLogConnection {
  const db = eventLogDbs.get(log);
  return db === undefined ? UNBOUND_EVENT_LOG_CONNECTION : boundEventLogConnection(db);
}

/** Adapter-edge connection identity for an EventBus backed by SqliteRigEventLog (workspaces-pocg.9 S32). */
export function sqliteConnectionForEventBus(bus: Pick<EventBus, "eventLog">): SqliteEventLogConnection {
  return sqliteConnectionForEventLog(bus.eventLog);
}

export class SqliteRigEventLog implements RigEventLog {
  constructor(private readonly db: Database.Database) {
    eventLogDbs.set(this, db);
  }

  isInTransaction(): boolean {
    return this.db.inTransaction;
  }

  isOpen(): boolean {
    return this.db.open;
  }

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

  hasAgentBoundarySince(nodeId: NodeId, since: Instant): boolean {
    const row = this.db.prepare(`SELECT 1 FROM events WHERE node_id = ? AND type = 'agent.activity'
      AND json_extract(payload, '$.activity.rawEvent') IN ('Stop', 'UserPromptSubmit')
      AND json_extract(payload, '$.activity.eventAt') > ? LIMIT 1`).get(nodeId, since);
    return row !== undefined;
  }

  hasAgentActivityOfKindsSince(nodeId: NodeId, rawEvents: readonly string[], since: Instant): boolean {
    const row = this.db.prepare(`SELECT 1 FROM events WHERE node_id = ? AND type = 'agent.activity'
      AND json_extract(payload, '$.activity.rawEvent') IN (${rawEvents.map(() => "?").join(", ")})
      AND json_extract(payload, '$.activity.eventAt') > ? LIMIT 1`).get(nodeId, ...rawEvents, since);
    return row !== undefined;
  }

  recentAgentActivityPayloads(nodeId: NodeId, limit: number): string[] {
    const rows = this.db.prepare("SELECT payload FROM events WHERE node_id = ? AND type = 'agent.activity' ORDER BY seq DESC LIMIT ?").all(nodeId, limit) as Array<{ payload: string }>;
    return rows.map((row) => row.payload);
  }

  latestSeatSkillsDriftObservation(nodeId: NodeId): { payload: string; createdAt: StoredTime } | undefined {
    const row = this.db.prepare("SELECT payload, created_at AS createdAt FROM events WHERE node_id = ? AND type = 'seat.skills_drift_observed' ORDER BY seq DESC LIMIT 1")
      .get(nodeId) as { payload: string; createdAt: string } | undefined;
    return row ? { payload: row.payload, createdAt: storedTimeOf(row.createdAt) } : undefined;
  }

  freshLaunchEvents(rigId: RigId): Array<{ nodeId: NodeId | null; payload: string }> {
    return this.db.prepare("SELECT node_id AS nodeId, payload FROM events WHERE rig_id = ? AND type = 'seat.fresh_launched' ORDER BY seq")
      .all(rigId) as Array<{ nodeId: NodeId | null; payload: string }>;
  }

  restoreStartedEvent(seq: number): StoredEvent | undefined {
    const row = this.db.prepare("SELECT seq, rig_id, node_id, type, payload, created_at FROM events WHERE seq = ? AND type = 'restore.started'").get(seq) as EventRow | undefined;
    return row ? toStored(row) : undefined;
  }

  nextRestoreStartedSeq(rigId: RigId, afterSeq: number): number | undefined {
    const row = this.db.prepare("SELECT seq FROM events WHERE rig_id = ? AND type = 'restore.started' AND seq > ? ORDER BY seq LIMIT 1").get(rigId, afterSeq) as { seq: number } | undefined;
    return row?.seq;
  }

  firstRestoreCompletedBetween(rigId: RigId, afterSeq: number, beforeSeq: number | undefined): StoredEvent | undefined {
    const row = this.db.prepare(
      `SELECT seq, rig_id, node_id, type, payload, created_at FROM events
         WHERE rig_id = ? AND type = 'restore.completed' AND seq > ?${beforeSeq !== undefined ? " AND seq < ?" : ""}
         ORDER BY seq LIMIT 1`,
    ).get(...(beforeSeq !== undefined ? [rigId, afterSeq, beforeSeq] : [rigId, afterSeq])) as EventRow | undefined;
    return row ? toStored(row) : undefined;
  }

  restoreReconciliationsOfAttempt(rigId: RigId, attemptId: number): StoredEvent[] {
    const rows = this.db.prepare(
      "SELECT seq, rig_id, node_id, type, payload, created_at FROM events WHERE rig_id = ? AND type = 'restore.outcome_reconciled' AND json_valid(payload) AND json_extract(payload, '$.attemptId') = ? ORDER BY seq",
    ).all(rigId, attemptId) as EventRow[];
    return rows.map(toStored);
  }

  damagedRestoreReconciliationSeqs(rigId: RigId, afterSeq: number, beforeSeq: number | undefined): number[] {
    const rows = this.db.prepare(
      `SELECT seq FROM events WHERE rig_id = ? AND type = 'restore.outcome_reconciled' AND NOT json_valid(payload) AND seq > ?${beforeSeq !== undefined ? " AND seq < ?" : ""} ORDER BY seq`,
    ).all(...(beforeSeq !== undefined ? [rigId, afterSeq, beforeSeq] : [rigId, afterSeq])) as Array<{ seq: number }>;
    return rows.map((row) => row.seq);
  }

  nodeEventsNewestFirst(nodeId: NodeId, types: readonly string[], limit?: number): StoredEvent[] {
    const rows = this.db.prepare(
      `SELECT seq, rig_id, node_id, type, payload, created_at FROM events WHERE node_id = ? AND type IN (${typeList(types)}) ORDER BY seq DESC${limit !== undefined ? " LIMIT ?" : ""}`,
    ).all(nodeId, ...(limit !== undefined ? [limit] : [])) as EventRow[];
    return rows.map(toStored);
  }

  rigEventsNewestFirst(rigId: RigId, types: readonly string[], limit?: number): StoredEvent[] {
    const rows = this.db.prepare(
      `SELECT seq, rig_id, node_id, type, payload, created_at FROM events WHERE rig_id = ? AND type IN (${typeList(types)}) ORDER BY seq DESC${limit !== undefined ? " LIMIT ?" : ""}`,
    ).all(rigId, ...(limit !== undefined ? [limit] : [])) as EventRow[];
    return rows.map(toStored);
  }

  eventsNewestFirst(types: readonly string[], limit?: number): StoredEvent[] {
    const rows = this.db.prepare(
      `SELECT seq, rig_id, node_id, type, payload, created_at FROM events WHERE type IN (${typeList(types)}) ORDER BY seq DESC${limit !== undefined ? " LIMIT ?" : ""}`,
    ).all(...(limit !== undefined ? [limit] : [])) as EventRow[];
    return rows.map(toStored);
  }

  eventsOfTypesByNode(types: readonly string[]): StoredEvent[] {
    const rows = this.db.prepare(
      `SELECT seq, rig_id, node_id, type, payload, created_at FROM events WHERE type IN (${typeList(types)}) ORDER BY node_id, seq DESC`,
    ).all() as EventRow[];
    return rows.map(toStored);
  }

  latestRestoreCompletedAfter(rigId: RigId, afterSeq: number): StoredEvent | undefined {
    const row = this.db.prepare(
      "SELECT seq, rig_id, node_id, type, payload, created_at FROM events WHERE rig_id = ? AND type = 'restore.completed' AND seq > ? ORDER BY seq DESC LIMIT 1",
    ).get(rigId, afterSeq) as EventRow | undefined;
    return row ? toStored(row) : undefined;
  }

  latestNodeReconciliationOfAttempt(rigId: RigId, nodeId: NodeId, attemptId: number): StoredEvent | undefined {
    const row = this.db.prepare(
      "SELECT seq, rig_id, node_id, type, payload, created_at FROM events WHERE rig_id = ? AND node_id = ? AND type = 'restore.outcome_reconciled' AND json_valid(payload) AND json_extract(payload, '$.attemptId') = ? ORDER BY seq DESC LIMIT 1",
    ).get(rigId, nodeId, attemptId) as EventRow | undefined;
    return row ? toStored(row) : undefined;
  }

  latestDamagedNodeReconciliationSeqAfter(rigId: RigId, nodeId: NodeId, afterSeq: number): number | undefined {
    const row = this.db.prepare(
      "SELECT seq FROM events WHERE rig_id = ? AND node_id = ? AND type = 'restore.outcome_reconciled' AND NOT json_valid(payload) AND seq > ? ORDER BY seq DESC LIMIT 1",
    ).get(rigId, nodeId, afterSeq) as { seq: number } | undefined;
    return row?.seq;
  }
}
