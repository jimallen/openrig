import type { Checkpoint, ContinuityState, Edge, EnvReceipt, NodeWithBinding, Pod, Rig, Session } from "./types.js";
import type { RestoreSnapshotSelection, RestoreSnapshotSummary } from "./restore-result.js";
import type { StartupAction } from "./startup-block.js";
import type { NodeId } from "./node-id.js";
import { parseSqliteUtcMs } from "./sqlite-time.js";
import type { RigId } from "./rig-id.js";
import type { StoredTime, TimeText } from "./time-values.js";

/** OF-51: one row of a snapshot listing whose saved data cannot be read: named, flagged, never hidden and never a 500. */
export interface UnreadableSnapshot {
  id: string;
  rigId: RigId;
  kind: string;
  status: string;
  /** workspaces-pocg.15: the stored text, minted by the adapter's row mapping; the listing serves the text. */
  createdAt: StoredTime;
  data: null;
  /** Why the row cannot be read. */
  unreadable: string;
}

/** A listing entry as it is served (workspaces-pocg.15): an unreadable row's time is the text the store holds, in the field's own position. */
export type SnapshotListingEntryView = Snapshot | (Omit<UnreadableSnapshot, "createdAt"> & { createdAt: string });

export function snapshotListingEntryView(entry: Snapshot | UnreadableSnapshot): SnapshotListingEntryView {
  return isUnreadableSnapshot(entry) ? { ...entry, createdAt: entry.createdAt.text } : entry;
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

export interface SnapshotListOptions {
  kind?: string;
  limit?: number;
}

/**
 * The record of a rig's snapshots, as the domain asks of it (workspaces-pocg.9 U4a: the port, in the domain's words; the SQLite side is
 * adapters/sqlite-snapshot-repository.ts). A row whose saved data is damaged is never a 500 for the rows beside it: lookups of "the newest"
 * skip it, a listing names it `unreadable`, and naming one by id throws UnreadableSnapshotError.
 */
export interface SnapshotRepository {
  /**
   * TRANSITIONAL (U12d deletes it with the guards that call it): true when this store writes through the given storage handle. SnapshotCapture and
   * RestoreOrchestrator still open their own transaction around calls to the store, which is atomic only on one connection, so their constructors and
   * createApp refuse a store for which this is false.
   */
  sharesConnectionWith(handle: unknown): boolean;
  /** Whether a snapshot exists, including an unreadable saved snapshot. */
  hasSnapshot(id: string): boolean;
  /** Save a snapshot of the rig and return it as stored. */
  createSnapshot(rigId: RigId, kind: string, data: SnapshotData): Snapshot;
  /** Throws `UnreadableSnapshotError` when the row exists but its saved data is damaged. */
  getSnapshot(id: string): Snapshot | null;
  /** The newest readable auto-pre-down snapshot; a damaged row is skipped. */
  findLatestAutoPreDown(rigId: RigId): Snapshot | null;
  /**
   * The latest snapshot whose saved data carries the structural metadata a restore's pre-validation requires (isRestoreUsableSnapshotData).
   * It prefers the most recent of the crash-insurance tier {auto-pre-down, auto-periodic}: a newer auto-periodic beats a stale
   * auto-pre-down, a genuinely fresher auto-pre-down still wins; manual, pre_restore and auto-rehydrate rank below the tier. Damaged and
   * unusable rows are skipped. Null when none is usable.
   */
  findLatestRestoreUsable(rigId: RigId): Snapshot | null;
  /** Resolve an exact or policy-ranked restore source and return the evidence needed to make that decision legible before any restore mutation. */
  selectRestoreUsable(rigId: RigId, snapshotId?: string, nowMs?: number): RestoreSnapshotSelectionOutcome;
  /** The newest readable snapshot of the rig; a damaged row is skipped. */
  getLatestSnapshot(rigId: RigId): Snapshot | null;
  /** Every snapshot of the rig, newest first; a damaged row is listed too, flagged `unreadable` with `data: null`. */
  listSnapshots(rigId: RigId, opts?: SnapshotListOptions): Array<Snapshot | UnreadableSnapshot>;
  /** Keep the newest `keepCount` snapshots of the rig and delete the rest; returns how many were deleted. */
  pruneSnapshots(rigId: RigId, keepCount: number): number;
  /** Kind-scoped retention: keep the newest `keepCount` of the given kind (never fewer than one) and delete only older rows of THAT kind. */
  pruneSnapshotsByKind(rigId: RigId, kind: string, keepCount: number): number;
}

export function summarizeSnapshot(snapshot: Snapshot, nowMs: number = Date.now()): RestoreSnapshotSummary {
  return {
    snapshotId: snapshot.id,
    kind: snapshot.kind,
    createdAt: snapshot.createdAt,
    ageMs: Math.max(0, nowMs - parseSqliteUtcMs(snapshot.createdAt)),
  };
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

export interface Snapshot {
  id: string;
  rigId: RigId;
  kind: string;
  status: string;
  data: SnapshotData;
  /** When the store wrote the snapshot (the column's DEFAULT datetime('now')), as the store holds it, verbatim (workspaces-pocg.15). A decision
   *  reads it as it always has (parseSqliteUtcMs: a listing's ageMs, restore's strictly-newer fallback). */
  createdAt: TimeText;
}

export interface SnapshotData {
  rig: Rig;
  nodes: NodeWithBinding[];
  edges: Edge[];
  sessions: Session[];
  /** OPR.0.5.7.1 D1 — the ACTIVE-OCCUPANT relation, captured explicitly at
   *  snapshot time: nodeId -> the session row id that was the node's live
   *  occupant, or null when no single occupant existed at capture (zero or
   *  several running rows). Restore consumes this directly; it never infers
   *  the occupant from row ordering. Absent on legacy snapshots — restore
   *  then falls back to the uniquely-running invariant, and ambiguity makes
   *  the seat unrecoverable-until-resolved, never newest-row-wins. */
  activeSessionIdByNode?: Record<string, string | null>;
  /** OPR.0.5.9.14 — explicit occupant truth. Unlike the legacy relation map,
   *  this never overloads null: zero candidates is absent, one live candidate
   *  is resolved, and multiple candidates retain their exact ids. */
  activeOccupantsByNode?: Record<string, SnapshotOccupantState>;
  /** The immutable intended membership for this snapshot's restore attempt.
   *  Historical node records remain in `nodes` but are not in this roster. */
  topologyRoster?: SnapshotTopologyRoster;
  checkpoints: Record<string, Checkpoint | null>;
  pods?: Pod[];
  continuityStates?: ContinuityState[];
  nodeStartupContext?: Record<string, NodeStartupSnapshot | null>;
  envReceipt?: EnvReceipt | null;
}

export type SnapshotOccupantState =
  | { kind: "resolved"; sessionId: string }
  | { kind: "absent" }
  | { kind: "ambiguous"; candidateIds: string[] };

interface PersistedProjectionEntry {
  category: string;
  effectiveId: string;
  sourceSpec: string;
  sourcePath: string;
  resourcePath: string;
  absolutePath: string;
  resourceType?: string;
  mergeStrategy?: string;
  target?: string;
}

export interface NodeStartupSnapshot {
  projectionEntries: PersistedProjectionEntry[];
  resolvedStartupFiles: import("./runtime-adapter.js").ResolvedStartupFile[];
  startupActions: StartupAction[];
  runtime: string;
}

interface SnapshotTopologyRoster {
  version: 1;
  source: "materialized_topology" | "operator_explicit" | "legacy_current_nodes";
  intendedNodeIds: NodeId[];
}
