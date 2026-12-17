import type Database from "better-sqlite3";
import { ulid } from "ulid";
import type { RestoreUsableSnapshot, Snapshot, SnapshotData } from "../domain/snapshot-repository.js";
import {
  UnreadableSnapshotError,
  type RestoreSnapshotSelectionOutcome, type SnapshotListOptions, type SnapshotRepository, type UnreadableSnapshot,
} from "../domain/snapshot-repository.js";
import { latestRestoreSource, selectRestoreSource, type RestoreSourceCandidate } from "../domain/restore-source-policy.js";
import { parseSqliteUtcMs } from "../domain/sqlite-time.js";
import type { RigId } from "../domain/rig-id.js";
import { readStoredJson } from "../domain/stored-json.js";
import { storedInstantMs, storedTimeOf, timeTextOf } from "../domain/time-values.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";

// workspaces-pocg.9 U4a: the SQLite side of the snapshot port (domain/snapshot-repository.ts), the snapshots table. What a usable snapshot IS
// Restore ranking and refusals live in the domain; this adapter supplies stored capture facts.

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
   * The domain ranks validated stored capture facts and skips damaged rows.
   *
   * Distinct from `findLatestUsableSnapshot` (rig-repository.ts, L2): that
   * helper requires at least one persisted resume token and is consumed by
   * the lifecycle projection. This helper only requires structural metadata
   * `RestoreOrchestrator.restore` actually inspects, so terminal-only or
   * resume-tokenless rigs still resolve.
   */
  findLatestRestoreUsable(rigId: RigId): RestoreUsableSnapshot | null {
    return latestRestoreSource(this.restoreCandidates(rigId));
  }

  /** Resolve an exact or policy-ranked restore source and return the evidence
   * needed to make that decision legible before any restore mutation. */
  selectRestoreUsable(rigId: RigId, snapshotId?: string, nowMs: number = Date.now()): RestoreSnapshotSelectionOutcome {
    const requestedRow = snapshotId
      ? this.db.prepare("SELECT rowid AS insertion_order, * FROM snapshots WHERE id = ?").get(snapshotId) as RestoreSnapshotRow | undefined
      : undefined;
    const automaticSnapshot = snapshotId ? null : this.findLatestRestoreUsable(rigId);
    const automaticSource = automaticSnapshot
      ? { snapshot: automaticSnapshot, createdAtMs: restoreCreatedAtMs(automaticSnapshot.createdAt) }
      : null;
    return selectRestoreSource(
      rigId,
      this.restoreCandidates(rigId),
      snapshotId,
      requestedRow ? this.restoreCandidate(requestedRow) : undefined,
      automaticSource,
      nowMs,
    );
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
  listSnapshots(rigId: RigId, opts?: SnapshotListOptions): (Snapshot | UnreadableSnapshot)[] {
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

  private restoreCandidates(rigId: RigId): RestoreSourceCandidate[] {
    const rows = this.db.prepare("SELECT rowid AS insertion_order, * FROM snapshots WHERE rig_id = ?")
      .all(rigId) as RestoreSnapshotRow[];
    return rows.map((row) => this.restoreCandidate(row));
  }

  private restoreCandidate(row: RestoreSnapshotRow): RestoreSourceCandidate {
    const createdAtMs = restoreCreatedAtMs(row.created_at);
    return {
      id: row.id,
      rigId: row.rig_id,
      snapshot: this.rowToSnapshot(row),
      createdAtMs,
      insertionOrder: row.insertion_order,
    };
  }

  /** Null when the row's saved data is not JSON (OF-51). Valid-JSON rows keep `data: unknown` until narrowed by a domain decoder. */
  private rowToSnapshot(row: SnapshotRow): Snapshot | null {
    const data = readStoredJson(row.data);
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

interface RestoreSnapshotRow extends SnapshotRow {
  insertion_order: number;
}

/** Restore has historically accepted an explicit ISO offset as well as the
 * store's UTC spellings. Validate the calendar date before translating it to
 * a domain moment: Date.parse alone normalises impossible dates. */
function restoreCreatedAtMs(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const stored = storedInstantMs(raw);
  if (stored !== null) return stored;
  const zoned = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/.exec(raw);
  if (!zoned) return null;
  const [, year, month, day, hour, minute, second, , zone] = zoned;
  const [y, m, d, h, min, s] = [year, month, day, hour, minute, second].map(Number);
  if (y === undefined || m === undefined || d === undefined || h === undefined || min === undefined || s === undefined || zone === undefined) return null;
  const zoneHour = zone === "Z" ? 0 : Number(zone.slice(1, 3));
  const zoneMinute = zone === "Z" ? 0 : Number(zone.slice(4, 6));
  if (zoneHour > 23 || zoneMinute > 59) return null;
  const calendar = new Date(0);
  calendar.setUTCFullYear(y, m - 1, d);
  calendar.setUTCHours(h, min, s, 0);
  if (calendar.getUTCFullYear() !== y || calendar.getUTCMonth() !== m - 1 || calendar.getUTCDate() !== d
    || calendar.getUTCHours() !== h || calendar.getUTCMinutes() !== min || calendar.getUTCSeconds() !== s) return null;
  const parsed = parseSqliteUtcMs(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

