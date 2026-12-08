import type Database from "better-sqlite3";
import { ulid } from "ulid";
import type { Snapshot, SnapshotData } from "../domain/snapshot-repository.js";
import {
  isRestoreUsableSnapshotData, summarizeSnapshot, UnreadableSnapshotError,
  type RestoreSnapshotSelectionOutcome, type SnapshotListOptions, type SnapshotRepository, type UnreadableSnapshot,
} from "../domain/snapshot-repository.js";
import { parseSqliteUtcMs } from "../domain/sqlite-time.js";
import type { RigId } from "../domain/rig-id.js";
import { readStoredJson } from "../domain/stored-json.js";
import { storedTimeOf, timeTextOf } from "../domain/time-values.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";

// workspaces-pocg.9 U4a: the SQLite side of the snapshot port (domain/snapshot-repository.ts), the snapshots table. What a usable snapshot IS
// (isRestoreUsableSnapshotData) and how one is summarised stay in the domain; the orderings, scans and prunes below are the adapter's.

export class SqliteSnapshotRepository implements SnapshotRepository {
  /** The handle this repository was built on: the composition root and the createApp guard compare it; no domain code reads it. */
  readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
  }

  hasSnapshot(id: string): boolean {
    return this.db.prepare("SELECT 1 FROM snapshots WHERE id = ?").get(id) !== undefined;
  }

  createSnapshot(rigId: RigId, kind: string, data: SnapshotData): Snapshot {
    const id = ulid();
    this.db
      .prepare(
        "INSERT INTO snapshots (id, rig_id, kind, data) VALUES (?, ?, ?, ?)"
      )
      .run(id, rigId, kind, JSON.stringify(data));

    return this.snapshotOrThrow(
      this.db.prepare("SELECT * FROM snapshots WHERE id = ?").get(id) as SnapshotRow
    );
  }

  /** Throws `UnreadableSnapshotError` when the row exists but its saved data is damaged. */
  getSnapshot(id: string): Snapshot | null {
    const row = this.db
      .prepare("SELECT * FROM snapshots WHERE id = ?")
      .get(id) as SnapshotRow | undefined;
    return row ? this.snapshotOrThrow(row) : null;
  }

  /** The newest readable auto-pre-down snapshot; a damaged row is skipped. */
  findLatestAutoPreDown(rigId: RigId): Snapshot | null {
    const rows = this.db
      .prepare(
        "SELECT * FROM snapshots WHERE rig_id = ? AND kind = 'auto-pre-down' ORDER BY created_at DESC"
      )
      .all(rigId) as SnapshotRow[];
    return firstReadable(rows, (row) => this.rowToSnapshot(row));
  }

  /**
   * Returns the latest snapshot whose persisted `data` carries the minimum
   * structural metadata `RestoreOrchestrator.restore`'s pre-validation requires.
   *
   * OPR.0.3.4.9 Option Y: prefers the most-recent of the crash-insurance tier
   * {auto-pre-down, auto-periodic} -- the freshest of the two wins. A newer
   * auto-periodic beats a stale auto-pre-down (the crash fix); a genuinely-
   * fresher auto-pre-down still wins (graceful-cycle preserved). Manual,
   * pre_restore, and auto-rehydrate remain below the tier (unchanged).
   *
   * The SQL query orders by `(kind IN ('auto-pre-down','auto-periodic')) DESC,
   * created_at DESC, rowid DESC`. The in-memory loop validates each candidate and
   * skips snapshots with corrupted JSON or missing topology metadata, returning
   * the first usable row. Returns null when no usable snapshot exists.
   *
   * Distinct from `findLatestUsableSnapshot` (rig-repository.ts, L2): that
   * helper requires at least one persisted resume token and is consumed by
   * the lifecycle projection. This helper only requires structural metadata
   * `RestoreOrchestrator.restore` actually inspects, so terminal-only or
   * resume-tokenless rigs still resolve.
   */
  findLatestRestoreUsable(rigId: RigId): Snapshot | null {
    const rows = this.db
      .prepare(
        "SELECT * FROM snapshots WHERE rig_id = ? ORDER BY (kind IN ('auto-pre-down', 'auto-periodic')) DESC, created_at DESC, rowid DESC"
      )
      .all(rigId) as SnapshotRow[];

    for (const row of rows) {
      const snapshot = this.rowToSnapshot(row);
      if (!snapshot || !isRestoreUsableSnapshotData(snapshot.data)) continue;
      return snapshot;
    }
    return null;
  }

  /** Resolve an exact or policy-ranked restore source and return the evidence
   * needed to make that decision legible before any restore mutation. */
  selectRestoreUsable(rigId: RigId, snapshotId?: string, nowMs: number = Date.now()): RestoreSnapshotSelectionOutcome {
    let snapshot: Snapshot | null;
    if (snapshotId) {
      const row = this.db.prepare("SELECT * FROM snapshots WHERE id = ?").get(snapshotId) as SnapshotRow | undefined;
      if (!row) return { ok: false, code: "snapshot_not_found", message: `Snapshot ${snapshotId} not found` };
      if (row.rig_id !== rigId) {
        return { ok: false, code: "snapshot_wrong_rig", message: `Snapshot ${snapshotId} belongs to rig ${row.rig_id}, not ${rigId}` };
      }
      snapshot = this.restoreUsableRow(row);
      if (!snapshot) {
        return { ok: false, code: "snapshot_unusable", message: `Snapshot ${snapshotId} is not structurally restore-usable` };
      }
    } else {
      snapshot = this.findLatestRestoreUsable(rigId);
      if (!snapshot) return { ok: false, code: "no_usable_snapshot", message: `No usable snapshot for rig ${rigId}` };
    }

    const chosen: Snapshot = snapshot; // narrowed above; a const keeps that inside the callbacks below
    // Equal second-resolution timestamps still have an insertion order. Scan
    // only newer rows, retaining restore's tolerant parse for damaged captures.
    const candidates = this.db.prepare("SELECT * FROM snapshots WHERE rig_id = ? ORDER BY created_at DESC, rowid DESC")
      .all(rigId) as SnapshotRow[];
    const selectedIndex = candidates.findIndex((candidate) => candidate.id === chosen.id);
    // A concurrent pruner can remove the selected row after it was read. Its
    // insertion position is then unknown, so only strictly newer timestamps count.
    const newerRows = selectedIndex < 0
      ? candidates.filter((row) => parseSqliteUtcMs(row.created_at) > parseSqliteUtcMs(chosen.createdAt))
      : candidates.slice(0, selectedIndex);
    const newer = newerRows.flatMap((row) => {
      const candidate = this.restoreUsableRow(row);
      return candidate ? [candidate] : [];
    })
      .find((candidate) => isRestoreUsableSnapshotData(candidate.data));
    const mode = snapshotId ? "explicit" as const : "automatic" as const;
    return {
      ok: true,
      snapshot,
      selection: {
        ...summarizeSnapshot(snapshot, nowMs),
        mode,
        rationale: mode === "explicit"
          ? "operator selected this exact restore-usable snapshot"
          : "automatic crash-insurance ranking prefers auto-pre-down/auto-periodic, then newest usable",
        newerUsableAlternative: newer ? summarizeSnapshot(newer, nowMs) : null,
      },
    };
  }

  /** The newest readable snapshot of the rig; a damaged row is skipped, never a 500 for the rows beside it. */
  getLatestSnapshot(rigId: RigId): Snapshot | null {
    const rows = this.db
      .prepare(
        "SELECT * FROM snapshots WHERE rig_id = ? ORDER BY created_at DESC, rowid DESC"
      )
      .all(rigId) as SnapshotRow[];
    return firstReadable(rows, (row) => this.rowToSnapshot(row));
  }

  /** Every snapshot of the rig, newest first. A row whose saved data is damaged is listed too, flagged `unreadable`
   *  with `data: null` (it is not restorable, and it is not hidden either). */
  listSnapshots(rigId: RigId, opts?: SnapshotListOptions): Array<Snapshot | UnreadableSnapshot> {
    let sql = "SELECT * FROM snapshots WHERE rig_id = ?";
    const params: unknown[] = [rigId];

    if (opts?.kind) {
      sql += " AND kind = ?";
      params.push(opts.kind);
    }

    sql += " ORDER BY created_at DESC, rowid DESC";

    if (opts?.limit) {
      sql += " LIMIT ?";
      params.push(opts.limit);
    }

    const rows = this.db.prepare(sql).all(...params) as SnapshotRow[];
    return rows.map((r) => this.rowToSnapshot(r) ?? {
      id: r.id, rigId: r.rig_id, kind: r.kind, status: r.status, createdAt: storedTimeOf(r.created_at),
      data: null, unreadable: "its saved data is not JSON",
    });
  }

  pruneSnapshots(rigId: RigId, keepCount: number): number {
    // Select the small keeper set in SQLite: expanding every discarded ID into
    // a parameter makes retention fail above SQLite's variable-number limit.
    return this.db.prepare(`DELETE FROM snapshots
      WHERE rig_id = ? AND id NOT IN (
        SELECT id FROM snapshots WHERE rig_id = ?
        ORDER BY created_at DESC, rowid DESC LIMIT ?
      )`).run(rigId, rigId, keepCount).changes;
  }

  /** OPR.0.3.4.9 — kind-scoped retention. Keeps the newest `keepCount` rows
   *  of the given kind and deletes only older rows of THAT kind. Never touches
   *  other kinds. Hard floor: keepCount >= 1 (never prune to zero). */
  pruneSnapshotsByKind(rigId: RigId, kind: string, keepCount: number): number {
    const effectiveKeep = Math.max(1, keepCount);
    return this.db.prepare(`DELETE FROM snapshots
      WHERE rig_id = ? AND kind = ? AND id NOT IN (
        SELECT id FROM snapshots WHERE rig_id = ? AND kind = ?
        ORDER BY created_at DESC, rowid DESC LIMIT ?
      )`).run(rigId, kind, rigId, kind, effectiveKeep).changes;
  }

  private restoreUsableRow(row: SnapshotRow): Snapshot | null {
    const snapshot = this.rowToSnapshot(row);
    return snapshot && isRestoreUsableSnapshotData(snapshot.data) ? snapshot : null;
  }

  /** Null when the row's saved data is not JSON (OF-51). */
  private rowToSnapshot(row: SnapshotRow): Snapshot | null {
    const data = readStoredJson<SnapshotData>(row.data);
    if (data === undefined) return null;
    return {
      id: row.id,
      rigId: row.rig_id,
      kind: row.kind,
      status: row.status,
      data,
      createdAt: timeTextOf(row.created_at),
    };
  }

  private snapshotOrThrow(row: SnapshotRow): Snapshot {
    const snapshot = this.rowToSnapshot(row);
    if (!snapshot) throw new UnreadableSnapshotError(row.id);
    return snapshot;
  }
}


function firstReadable(rows: SnapshotRow[], read: (row: SnapshotRow) => Snapshot | null): Snapshot | null {
  for (const row of rows) {
    const snapshot = read(row);
    if (snapshot) return snapshot;
  }
  return null;
}

interface SnapshotRow {
  id: string;
  rig_id: RigId;
  kind: string;
  status: string;
  data: string;
  created_at: string;
}

