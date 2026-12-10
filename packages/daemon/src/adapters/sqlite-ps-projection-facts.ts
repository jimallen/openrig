import type Database from "better-sqlite3";
import type { NodeId } from "../domain/node-id.js";
import type { RigId } from "../domain/rig-id.js";
import type { PsProjectionFacts, PsRigSummary } from "../domain/ps-projection.js";
import { archiveWhereClause, type RigArchiveFilter } from "../domain/rig-repository.js";
import { storedTimeOf } from "../domain/time-values.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";

interface PsRigSummarySqlRow {
  rig_id: RigId;
  name: string;
  archived_at: string | null;
  node_count: number;
  latest_snapshot_at: string | null;
  auto_periodic_count: number;
}

/** Production SQLite adapter for PsProjectionService reads. */
export class SqlitePsProjectionFacts implements PsProjectionFacts {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
  }

  listRigSummaries(filter?: RigArchiveFilter): PsRigSummary[] {
    const cond = archiveWhereClause("r.archived_at", filter);
    const where = cond ? `WHERE ${cond}` : "";
    const rows = this.db.prepare(`
      SELECT
        r.id as rig_id,
        r.name,
        r.archived_at as archived_at,
        (SELECT COUNT(*) FROM nodes n WHERE n.rig_id = r.id) as node_count,
        (SELECT snap.created_at FROM snapshots snap WHERE snap.rig_id = r.id ORDER BY snap.created_at DESC, snap.id DESC LIMIT 1) as latest_snapshot_at,
        (SELECT COUNT(*) FROM snapshots snap WHERE snap.rig_id = r.id AND snap.kind = 'auto-periodic') as auto_periodic_count
      FROM rigs r
      ${where}
      ORDER BY r.name
    `).all() as PsRigSummarySqlRow[];
    return rows.map((row) => ({
      rigId: row.rig_id,
      name: row.name,
      archivedAt: row.archived_at === null ? null : storedTimeOf(row.archived_at),
      nodeCount: row.node_count,
      latestSnapshotAt: row.latest_snapshot_at === null ? null : storedTimeOf(row.latest_snapshot_at),
      autoPeriodicCount: row.auto_periodic_count,
    }));
  }

  listLatestSessionCreatedAt(filter?: RigArchiveFilter): Map<NodeId, string | null> {
    const cond = archiveWhereClause("r.archived_at", filter);
    const where = cond ? `WHERE ${cond}` : "";
    const rows = this.db.prepare(`
      SELECT n.id as node_id,
        (SELECT s.created_at FROM sessions s WHERE s.node_id = n.id ORDER BY s.id DESC LIMIT 1) as created_at
      FROM nodes n JOIN rigs r ON r.id = n.rig_id
      ${where}
    `).all() as Array<{ node_id: NodeId; created_at: string | null }>;
    return new Map(rows.map((row) => [row.node_id, row.created_at]));
  }
}
