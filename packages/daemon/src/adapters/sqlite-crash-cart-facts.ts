import Database from "better-sqlite3";
import { registerStoredInstantMs } from "../db/connection.js";
import { readCrashCartDiscovery, type CrashCartDiscovery, type CrashCartFacts, type CrashCartHeader, type CrashCartHeaderFacts, type CrashCartRigFacts, type CrashCartStoppedWorkFacts, type CrashCartStoredTime, type RigFound, type StoppedWork } from "../domain/crash/crash-cart-discovery.js";
import type { RigId } from "../domain/rig-id.js";
import type { QitemId } from "../domain/qitem-id.js";
import { createSqlitePriorNodeFilter, queueItemsHasDestinationNodeColumns } from "./sqlite-queue-destination-node.js";

/**
 * Open a COPIED daemon DB read-only. On the copy (in a writable scratch dir with its -wal/-shm
 * alongside) SQLite replays the WAL → the fresh, last-pre-crash view. Read-only is safe here because
 * the copy is disposable and the ORIGINALS are never opened by this path.
 */
export function openDaemonDbReadonly(copyDbPath: string): Database.Database {
  const db = new Database(copyDbPath, { readonly: true, fileMustExist: true });
  registerStoredInstantMs(db);
  return db;
}

export class SqliteCrashCartFacts implements CrashCartFacts {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }
  header(): CrashCartHeaderFacts {
    const row = readHeader(this.db);
    return { ...row, lastActivityAt: storedTime(row.lastActivityAt), lastBootAt: storedTime(row.lastBootAt), firstBootAt: storedTime(row.firstBootAt) };
  }
  foundOnHost(): CrashCartRigFacts[] { return readFoundOnHost(this.db).map((row) => ({ ...row, lastActiveAt: storedTime(row.lastActiveAt) })); }
  whereWorkStopped(): CrashCartStoppedWorkFacts[] { return readWhereWorkStopped(this.db).map((row) => ({ ...row, claimedAt: storedTime(row.claimedAt), tsUpdated: { raw: row.tsUpdated } })); }
}

function storedTime(value: string | null): CrashCartStoredTime | null { return value === null ? null : { raw: value }; }

/** Open only the copied database and close it after discovery, including on errors. */
export function readCrashCartCopy(copyDbPath: string): CrashCartDiscovery {
  const db = openDaemonDbReadonly(copyDbPath);
  try { return readCrashCartDiscovery(new SqliteCrashCartFacts(db)); }
  finally { db.close(); }
}

function readHeader(db: Database.Database): Omit<CrashCartHeader, "stopReason" | "priorUptimeMs"> {
  const id = db
    .prepare("SELECT host_id, minted_at, reconciled_at FROM self_host_identity WHERE singleton = 1")
    .get() as { host_id: string; minted_at: string; reconciled_at: string } | undefined;
  // Newest write across the durable tables. stored_instant_ms() compares every stored timestamp
  // format chronologically at millisecond precision (rejecting impossible dates as NULLS LAST
  // and parsing extended years); we return the ORIGINAL string of that newest row.
  const act = db
    .prepare(
      `SELECT ts FROM (
         SELECT last_seen_at AS ts FROM sessions
         UNION ALL SELECT created_at FROM sessions
         UNION ALL SELECT created_at FROM events
         UNION ALL SELECT ts_updated FROM queue_items
         UNION ALL SELECT last_seen_at FROM discovered_sessions
         UNION ALL SELECT reconciled_at FROM self_host_identity WHERE singleton = 1
       ) WHERE ts IS NOT NULL ORDER BY stored_instant_ms(ts) DESC NULLS LAST LIMIT 1`,
    )
    .get() as { ts: string } | undefined;
  return {
    lastActivityAt: act?.ts ?? null,
    lastBootAt: id?.reconciled_at ?? null,
    firstBootAt: id?.minted_at ?? null,
    hostId: id?.host_id ?? null,
  };
}

function readFoundOnHost(db: Database.Database): RigFound[] {
  // Per rig: seat count + counts folded over the LATEST session per node (max ULID id, per the
  // daemon's own latest-per-node convention) + newest persisted last_seen_at.
  const rows = db
    .prepare(
      `SELECT r.id AS rigId, r.name AS rigName,
         (SELECT COUNT(*) FROM nodes n WHERE n.rig_id = r.id) AS seatCount,
         (SELECT COUNT(*) FROM nodes n WHERE n.rig_id = r.id
            AND (SELECT s.status FROM sessions s WHERE s.node_id = n.id ORDER BY s.id DESC LIMIT 1) = 'running'
         ) AS runningCount,
         (SELECT COUNT(*) FROM nodes n WHERE n.rig_id = r.id
            AND (SELECT s.resume_last_probe_status FROM sessions s WHERE s.node_id = n.id ORDER BY s.id DESC LIMIT 1) = 'resumable'
         ) AS resumableCount,
         (SELECT MAX(s.last_seen_at) FROM sessions s JOIN nodes n ON s.node_id = n.id WHERE n.rig_id = r.id) AS lastActiveAt
       FROM rigs r
       WHERE r.archived_at IS NULL
       ORDER BY r.name ASC`,
    )
    .all() as Array<{
    rigId: RigId;
    rigName: string;
    seatCount: number;
    runningCount: number;
    resumableCount: number;
    lastActiveAt: string | null;
  }>;
  return rows.map((r) => ({
    rigId: r.rigId,
    rigName: r.rigName,
    seatCount: r.seatCount,
    runningCount: r.runningCount,
    resumableCount: r.resumableCount,
    lastActiveAt: r.lastActiveAt ?? null,
  }));
}

function readWhereWorkStopped(db: Database.Database): StoppedWork[] {
  if (queueItemsHasDestinationNodeColumns(db)) {
    const rows = db
      .prepare(
        `SELECT qitem_id AS qitemId, destination_session AS destinationSession, source_session AS sourceSession,
                state, claimed_at AS claimedAt, summary, ts_updated AS tsUpdated,
                destination_node_id, destination_node_recorded
         FROM queue_items
         WHERE state = 'in-progress'
         ORDER BY stored_instant_ms(ts_updated) DESC NULLS LAST, qitem_id DESC`,
      )
      .all() as Array<{
      qitemId: QitemId;
      destinationSession: string;
      sourceSession: string;
      state: string;
      claimedAt: string | null;
      summary: string | null;
      tsUpdated: string;
      destination_node_id: string | null;
      destination_node_recorded: number;
    }>;
    const isPriorNode = createSqlitePriorNodeFilter(db);
    return rows
      .filter((r) => !isPriorNode(r.destinationSession, r))
      .map((r) => ({
        qitemId: r.qitemId,
        destinationSession: r.destinationSession,
        sourceSession: r.sourceSession,
        state: r.state,
        claimedAt: r.claimedAt ?? null,
        summary: r.summary ?? null,
        tsUpdated: r.tsUpdated,
      }));
  }
  const rows = db
    .prepare(
      `SELECT qitem_id AS qitemId, destination_session AS destinationSession, source_session AS sourceSession,
              state, claimed_at AS claimedAt, summary, ts_updated AS tsUpdated
       FROM queue_items
       WHERE state = 'in-progress'
       ORDER BY stored_instant_ms(ts_updated) DESC NULLS LAST, qitem_id DESC`,
    )
    .all() as Array<{
    qitemId: QitemId;
    destinationSession: string;
    sourceSession: string;
    state: string;
    claimedAt: string | null;
    summary: string | null;
    tsUpdated: string;
  }>;
  return rows.map((r) => ({
    qitemId: r.qitemId,
    destinationSession: r.destinationSession,
    sourceSession: r.sourceSession,
    state: r.state,
    claimedAt: r.claimedAt ?? null,
    summary: r.summary ?? null,
    tsUpdated: r.tsUpdated,
  }));
}
