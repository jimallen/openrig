import type Database from "better-sqlite3";
import { ulid } from "ulid";
import type { RestoreSnapshotSelection, RestoreSnapshotSummary, Snapshot, SnapshotData } from "./types.js";
import { parseSqliteUtcMs } from "./sqlite-time.js";
import { readStoredJson } from "./stored-json.js";
import type { RigId } from "./rig-id.js";

/** OF-51: one row of a snapshot listing whose saved data cannot be read: named, flagged, never hidden and never a 500. */
export interface UnreadableSnapshot {
  id: string;
  rigId: RigId;
  kind: string;
  status: string;
  createdAt: string;
  data: null;
  /** Why the row cannot be read. */
  unreadable: string;
}

export function isUnreadableSnapshot(snapshot: Snapshot | UnreadableSnapshot): snapshot is UnreadableSnapshot {
  return (snapshot as UnreadableSnapshot).unreadable !== undefined;
}

/** OF-51: a saved snapshot whose `data` column is not JSON. Listing and "latest" lookups skip such a row; naming one
 *  snapshot by id throws this so the caller can say so (a 4xx), where it used to surface as a bare SyntaxError (a 500). */
export class UnreadableSnapshotError extends Error {
  constructor(readonly snapshotId: string) {
    super(`Snapshot ${snapshotId} is damaged: its saved data is not JSON`);
    this.name = "UnreadableSnapshotError";
  }
}

export type RestoreSnapshotSelectionOutcome =
  | { ok: true; snapshot: Snapshot; selection: RestoreSnapshotSelection }
  | { ok: false; code: "snapshot_not_found" | "snapshot_wrong_rig" | "snapshot_unusable" | "no_usable_snapshot"; message: string };

interface ListOptions {
  kind?: string;
  limit?: number;
}

export class SnapshotRepository {
  readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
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

    // Equal second-resolution timestamps still have an insertion order. Scan
    // only newer rows, retaining restore's tolerant parse for damaged captures.
    const candidates = this.db.prepare("SELECT * FROM snapshots WHERE rig_id = ? ORDER BY created_at DESC, rowid DESC")
      .all(rigId) as SnapshotRow[];
    const selectedIndex = candidates.findIndex((candidate) => candidate.id === snapshot!.id);
    // A concurrent pruner can remove the selected row after it was read. Its
    // insertion position is then unknown, so only strictly newer timestamps count.
    const newerRows = selectedIndex < 0
      ? candidates.filter((row) => parseSqliteUtcMs(row.created_at) > parseSqliteUtcMs(snapshot!.createdAt))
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
  listSnapshots(rigId: RigId, opts?: ListOptions): Array<Snapshot | UnreadableSnapshot> {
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
      id: r.id, rigId: r.rig_id, kind: r.kind, status: r.status, createdAt: r.created_at,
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
      createdAt: row.created_at,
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

export function summarizeSnapshot(snapshot: Snapshot, nowMs: number = Date.now()): RestoreSnapshotSummary {
  return {
    snapshotId: snapshot.id,
    kind: snapshot.kind,
    createdAt: snapshot.createdAt,
    ageMs: Math.max(0, nowMs - parseSqliteUtcMs(snapshot.createdAt)),
  };
}

interface SnapshotRow {
  id: string;
  rig_id: RigId;
  kind: string;
  status: string;
  data: string;
  created_at: string;
}

// Validates `SnapshotData` carries the minimum structural metadata
// `RestoreOrchestrator.restore`'s pre-validation requires.
//
// Per the L3b orch amendment: validate against actual SnapshotData. There is
// NO `data.bindings[]` field and `Session` has NO `runtime` field (runtime
// lives on nodes). Resume tokens are NOT required (resume-tokenless rigs are
// still restorable).
//
// Required:
//   - rig with non-empty id
//   - nodes array (may be empty — restore handles empty topologies)
//   - edges array (may be empty)
//   - sessions array (may be empty — `validatePreRestore` accepts empty)
//   - checkpoints object
//
// When sessions is non-empty, each session must have a non-empty sessionName
// and nodeId so node linkage can be resolved during restore. We do NOT check
// session.runtime because that field doesn't exist on Session (orch amendment).
export function isRestoreUsableSnapshotData(data: unknown): data is SnapshotData {
  if (!data || typeof data !== "object") return false;
  const d = data as SnapshotData;
  if (!d.rig || typeof d.rig.id !== "string" || d.rig.id.length === 0) return false;
  if (!Array.isArray(d.nodes)) return false;
  if (!Array.isArray(d.edges)) return false;
  if (!Array.isArray(d.sessions)) return false;
  if (!d.checkpoints || typeof d.checkpoints !== "object") return false;
  const nodeIds = new Set<string>();
  for (const node of d.nodes) {
    if (!node || typeof node !== "object") return false;
    if (typeof node.id !== "string" || node.id.length === 0) return false;
    if (typeof node.logicalId !== "string" || node.logicalId.length === 0) return false;
    if (nodeIds.has(node.id)) return false;
    nodeIds.add(node.id);
  }
  for (const s of d.sessions) {
    if (!s || typeof s !== "object") return false;
    if (typeof s.sessionName !== "string" || s.sessionName.length === 0) return false;
    if (typeof s.nodeId !== "string" || s.nodeId.length === 0) return false;
  }
  if (d.topologyRoster !== undefined) {
    const roster = d.topologyRoster;
    if (!roster || typeof roster !== "object" || Array.isArray(roster)) return false;
    const allowedSources = new Set(["materialized_topology", "operator_explicit", "legacy_current_nodes"]);
    if (roster.version !== 1 || !allowedSources.has(roster.source) || !Array.isArray(roster.intendedNodeIds)) return false;
    if (!roster.intendedNodeIds.every((nodeId) => typeof nodeId === "string" && nodeId.length > 0)) return false;
    if (new Set(roster.intendedNodeIds).size !== roster.intendedNodeIds.length) return false;
    if (roster.intendedNodeIds.some((nodeId) => !nodeIds.has(nodeId))) return false;
  }
  if (d.activeOccupantsByNode !== undefined) {
    if (!d.activeOccupantsByNode || typeof d.activeOccupantsByNode !== "object" || Array.isArray(d.activeOccupantsByNode)) return false;
    const intendedNodeIds = d.topologyRoster?.intendedNodeIds ?? [...nodeIds];
    if (intendedNodeIds.some((nodeId) => !(nodeId in d.activeOccupantsByNode!))) return false;
    if (Object.keys(d.activeOccupantsByNode).some((nodeId) => !nodeIds.has(nodeId))) return false;
    const sessionsById = new Map(d.sessions.map((session) => [session.id, session]));
    for (const [nodeId, state] of Object.entries(d.activeOccupantsByNode)) {
      if (!state || typeof state !== "object") return false;
      if (state.kind === "absent") continue;
      if (state.kind === "resolved" && typeof state.sessionId === "string" && state.sessionId.length > 0) {
        if (sessionsById.get(state.sessionId)?.nodeId !== nodeId) return false;
        continue;
      }
      if (state.kind === "ambiguous" && Array.isArray(state.candidateIds)) {
        // OF-263: any number of candidates. A seat whose fresh-launch records name no single resumable row (dangling, damaged
        // or contradictory) is recorded as ambiguous over zero or one row; requiring two made that one seat's state turn the
        // WHOLE snapshot unusable, so no seat of the rig could be restored. Restore fails the ambiguous seat on its own and goes on.
        if (new Set(state.candidateIds).size !== state.candidateIds.length) return false;
        if (state.candidateIds.some((id) => typeof id !== "string" || id.length === 0 || sessionsById.get(id)?.nodeId !== nodeId)) return false;
        continue;
      }
      return false;
    }
  }
  return true;
}
