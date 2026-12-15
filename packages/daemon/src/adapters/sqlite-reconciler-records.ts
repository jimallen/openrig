import { seatWriteAllowsEvent } from "../domain/seat/seat-writer.js";
import type Database from "better-sqlite3";
import type { EventBus } from "../domain/event-bus.js";
import { nodeId as mintNodeId } from "../domain/node-id.js";
import {
  Reconciler,
  type ArchivedActiveSession,
  type ReconcileRigSession,
  type ReconcilerRecords,
  type SessionDetachTarget,
} from "../domain/reconciler.js";
import { rigId as mintRigId, type RigId } from "../domain/rig-id.js";
import type { SessionLifecycle } from "../domain/seat-terminal.js";
import { sessionName as mintSessionName } from "../domain/session-name.js";
import type { SessionRecords } from "../domain/session-records.js";
import { INACTIVE_SESSION_STATUSES, sqlStatusList } from "../domain/session-status.js";
import type { PersistedEvent } from "../domain/rig-event-types.js";
import { appendEventInTransaction, sqliteConnectionForEventBus } from "./sqlite-rig-event-log.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";
import { SessionRegistry } from "../domain/session-registry.js";
import { SqliteSeatWriter } from "./sqlite-seat-writer.js";
import { seatOfNode } from "./sqlite-seat-reader.js";

function readArchivedActiveSessionRow(row: unknown): ArchivedActiveSession {
  if (typeof row !== "object" || row === null) {
    throw new Error("SqliteReconcilerRecords: unexpected non-object archived session row");
  }
  const id: unknown = Reflect.get(row, "id");
  const nodeIdVal: unknown = Reflect.get(row, "node_id");
  const sessionNameVal: unknown = Reflect.get(row, "session_name");
  const rigIdVal: unknown = Reflect.get(row, "rig_id");
  if (
    typeof id !== "string"
    || typeof nodeIdVal !== "string"
    || typeof sessionNameVal !== "string"
    || typeof rigIdVal !== "string"
  ) {
    throw new Error("SqliteReconcilerRecords: malformed archived session row");
  }
  return {
    id,
    nodeId: mintNodeId(nodeIdVal),
    sessionName: mintSessionName(sessionNameVal),
    rigId: mintRigId(rigIdVal),
  };
}

/**
 * Production SQLite adapter for `ReconcilerRecords` (workspaces-pocg.9.55, S12 / U12d Slice 1).
 * Owns the SQLite transaction pairing the seat writer's `detachSessionRow` (workspaces-3lrr) with `appendEventInTransaction`
 * so `domain/reconciler.ts` holds zero connection-sharing checks or transaction seams.
 */
export class SqliteReconcilerRecords implements ReconcilerRecords {
  private readonly db: Database.Database;
  private readonly sessionRecords: SessionRecords;
  private readonly seatWriter: SqliteSeatWriter;
  constructor(
    db: Database.Database,
    sessionRecords: SessionRecords,
  ) {
    this.db = db;
    this.sessionRecords = sessionRecords;
    if (!sqliteConnectionOf(sessionRecords).sharesConnectionWith(db)) {
      throw new Error("Reconciler: sessionRecords must share the same db handle");
    }
    this.seatWriter = new SqliteSeatWriter(db, new SessionRegistry(sessionRecords));
  }

  private detachRow(target: SessionDetachTarget): void {
    const seat = seatOfNode(this.db, target.nodeId);
    if (seat === null || !seatWriteAllowsEvent(this.seatWriter.detachSessionRow(seat, target.sessionId), "change")) {
      throw new Error("Session detach was not committed; no detach event was recorded.");
    }
  }

  listRigSessions(rigId: RigId): readonly ReconcileRigSession[] {
    return this.sessionRecords.sessionsOfRig(rigId);
  }

  listActiveArchivedSessions(rigId?: RigId): readonly ArchivedActiveSession[] {
    const rows = this.db.prepare(
      `SELECT s.id AS id, s.node_id AS node_id, s.session_name AS session_name, n.rig_id AS rig_id
         FROM sessions s JOIN nodes n ON n.id = s.node_id JOIN rigs r ON r.id = n.rig_id
        WHERE r.archived_at IS NOT NULL AND s.status NOT IN (${sqlStatusList(INACTIVE_SESSION_STATUSES)})
          AND (? IS NULL OR r.id = ?)
        ORDER BY s.created_at, s.id`,
    ).all(rigId ?? null, rigId ?? null);
    return rows.map(readArchivedActiveSessionRow);
  }

  private isArchivedSessionStillActive(sessionId: string): boolean {
    return Boolean(this.db.prepare(
      `SELECT 1 FROM sessions s JOIN nodes n ON n.id = s.node_id JOIN rigs r ON r.id = n.rig_id
        WHERE s.id = ? AND r.archived_at IS NOT NULL AND s.status NOT IN (${sqlStatusList(INACTIVE_SESSION_STATUSES)})`,
    ).get(sessionId));
  }

  detachSession(target: SessionDetachTarget): PersistedEvent {
    return this.db.transaction((): PersistedEvent => {
      this.detachRow(target);
      return appendEventInTransaction(this.db, {
        type: "session.detached",
        rigId: target.rigId,
        nodeId: target.nodeId,
        sessionName: target.sessionName,
      });
    })();
  }

  detachArchivedSessionIfStillActive(target: SessionDetachTarget): PersistedEvent | null {
    return this.db.transaction((): PersistedEvent | null => {
      if (!this.isArchivedSessionStillActive(target.sessionId)) return null;
      this.detachRow(target);
      return appendEventInTransaction(this.db, {
        type: "session.detached",
        rigId: target.rigId,
        nodeId: target.nodeId,
        sessionName: target.sessionName,
      });
    })();
  }
}

export interface ComposeReconcilerDeps {
  sessionRecords: SessionRecords;
  eventBus: EventBus;
  tmuxAdapter: SessionLifecycle;
}

/**
 * Composes `Reconciler` over one SQLite connection, checking `sessionRecords` then `eventBus`
 * before constructing the domain service (preserving exact refusal order and error messages).
 */
export function composeReconciler(db: Database.Database, deps: ComposeReconcilerDeps): Reconciler {
  const records = new SqliteReconcilerRecords(db, deps.sessionRecords);
  if (!sqliteConnectionForEventBus(deps.eventBus).sharesConnectionWith(db)) {
    throw new Error("Reconciler: eventBus must share the same db handle");
  }
  return new Reconciler({
    records,
    broadcast: { notify: (event) => deps.eventBus.notifySubscribers(event) },
    tmuxAdapter: deps.tmuxAdapter,
  });
}
