import type { ContinuityState } from "./continuity-states.js";
import type { EnvReceipt } from "./rig-services-types.js";
import type { Checkpoint, Edge, NodeWithBinding, Pod, Rig, Session } from "./types.js";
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
  return "unreadable" in snapshot;
}

/** OF-51: a saved snapshot whose `data` column is not JSON. Listing and "latest" lookups skip such a row; naming one
 *  snapshot by id throws this so the caller can say so (a 4xx), where it used to surface as a bare SyntaxError (a 500). */
export class UnreadableSnapshotError extends Error {
  readonly snapshotId: string;
  constructor(snapshotId: string) {
    super(`Snapshot ${snapshotId} is damaged: its saved data is not JSON`);
    this.snapshotId = snapshotId;
    this.name = "UnreadableSnapshotError";
  }
}

export type RestoreSnapshotSelectionOutcome =
  | { ok: true; snapshot: RestoreUsableSnapshot; selection: RestoreSnapshotSelection }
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
  findLatestRestoreUsable(rigId: RigId): RestoreUsableSnapshot | null;
  /** Resolve an exact or policy-ranked restore source and return the evidence needed to make that decision legible before any restore mutation. */
  selectRestoreUsable(rigId: RigId, snapshotId?: string, nowMs?: number): RestoreSnapshotSelectionOutcome;
  /** The newest readable snapshot of the rig; a damaged row is skipped. */
  getLatestSnapshot(rigId: RigId): Snapshot | null;
  /** Every snapshot of the rig, newest first; a damaged row is listed too, flagged `unreadable` with `data: null`. */
  listSnapshots(rigId: RigId, opts?: SnapshotListOptions): (Snapshot | UnreadableSnapshot)[];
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
function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOptionalNullableString(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

function isOptionalNullableBoolean(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "boolean";
}

function hasValidSessionResumeIdentityFields(row: Record<string, unknown>): boolean {
  // Note: `resumeType` is intentionally NOT rejected here when malformed — a malformed saved
  // `resumeType` must leave the snapshot restore-usable so per-seat gates can stop that seat
  // via `resumeTokenDescription(source: unknown)` without marking the entire snapshot unusable.
  return isOptionalNullableString(row["resumeToken"])
    && isOptionalNullableString(row["resumeProvenance"])
    && isOptionalNullableString(row["resumeLastVerified"])
    && isOptionalNullableString(row["resumeLastProbeStatus"])
    && isOptionalNullableString(row["startupStatus"])
    && isOptionalNullableString(row["startupCompletedAt"])
    && isOptionalNullableBoolean(row["freshStart"]);
}

function isValidActiveSessionIdMap(value: unknown): boolean {
  if (!isJsonRecord(value)) return false;
  for (const entry of Object.values(value)) {
    if (entry !== null && typeof entry !== "string") return false;
  }
  return true;
}

export function isRestoreUsableSnapshotData(data: unknown): data is SnapshotData {
  if (!isJsonRecord(data)) return false;
  const rawRig = data["rig"];
  if (!isJsonRecord(rawRig)) return false;
  const rigId = rawRig["id"];
  if (typeof rigId !== "string" || rigId.length === 0) return false;
  const nodes: unknown = data["nodes"];
  if (!Array.isArray(nodes)) return false;
  if (!Array.isArray(data["edges"])) return false;
  const sessions: unknown = data["sessions"];
  if (!Array.isArray(sessions)) return false;
  const checkpoints = data["checkpoints"];
  if (!isJsonRecord(checkpoints)) return false;
  if (data["activeSessionIdByNode"] !== undefined && !isValidActiveSessionIdMap(data["activeSessionIdByNode"])) return false;
  const nodeIds: Set<string> = new Set();
  for (const node of nodes) {
    if (!isJsonRecord(node)) return false;
    const id = node["id"];
    const logicalId = node["logicalId"];
    if (typeof id !== "string" || id.length === 0) return false;
    if (typeof logicalId !== "string" || logicalId.length === 0) return false;
    if (nodeIds.has(id)) return false;
    nodeIds.add(id);
  }
  const sessionsById: Map<string, Record<string, unknown>> = new Map();
  for (const s of sessions) {
    if (!isJsonRecord(s)) return false;
    const sessionName = s["sessionName"];
    const nodeId = s["nodeId"];
    if (typeof sessionName !== "string" || sessionName.length === 0) return false;
    if (typeof nodeId !== "string" || nodeId.length === 0) return false;
    if (!hasValidSessionResumeIdentityFields(s)) return false;
    const sessionId = s["id"];
    if (typeof sessionId === "string") sessionsById.set(sessionId, s);
  }
  let rosterNodeIds: string[] | undefined;
  if (data["topologyRoster"] !== undefined) {
    const roster = data["topologyRoster"];
    if (!isJsonRecord(roster)) return false;
    const allowedSources = new Set(["materialized_topology", "operator_explicit", "legacy_current_nodes"]);
    const rawIntended: unknown = roster["intendedNodeIds"];
    if (roster["version"] !== 1 || typeof roster["source"] !== "string" || !allowedSources.has(roster["source"]) || !Array.isArray(rawIntended)) return false;
    if (!rawIntended.every((nodeId): nodeId is string => typeof nodeId === "string" && nodeId.length > 0)) return false;
    if (new Set(rawIntended).size !== rawIntended.length) return false;
    if (rawIntended.some((nodeId) => !nodeIds.has(nodeId))) return false;
    rosterNodeIds = rawIntended;
  }
  if (data["activeOccupantsByNode"] !== undefined) {
    const occupants = data["activeOccupantsByNode"];
    if (!isJsonRecord(occupants)) return false;
    const intendedNodeIds = rosterNodeIds ?? [...nodeIds];
    if (intendedNodeIds.some((nodeId) => !Object.prototype.hasOwnProperty.call(occupants, nodeId))) return false;
    if (Object.keys(occupants).some((nodeId) => !nodeIds.has(nodeId))) return false;
    for (const [nodeId, rawState] of Object.entries(occupants)) {
      if (!isJsonRecord(rawState)) return false;
      if (rawState["kind"] === "absent") continue;
      const stateSessionId = rawState["sessionId"];
      if (rawState["kind"] === "resolved" && typeof stateSessionId === "string" && stateSessionId.length > 0) {
        if (sessionsById.get(stateSessionId)?.["nodeId"] !== nodeId) return false;
        continue;
      }
      const rawCandidates: unknown = rawState["candidateIds"];
      if (rawState["kind"] === "ambiguous" && Array.isArray(rawCandidates)) {
        // OF-263: any number of candidates. A seat whose fresh-launch records name no single resumable row (dangling, damaged
        // or contradictory) is recorded as ambiguous over zero or one row; requiring two made that one seat's state turn the
        // WHOLE snapshot unusable, so no seat of the rig could be restored. Restore fails the ambiguous seat on its own and goes on.
        if (new Set(rawCandidates).size !== rawCandidates.length) return false;
        if (rawCandidates.some((id) => typeof id !== "string" || id.length === 0 || sessionsById.get(id)?.["nodeId"] !== nodeId)) return false;
        continue;
      }
      return false;
    }
  }
  return true;
}

/** A stored snapshot whose `data` column holds valid JSON, not yet proven structurally restore-usable.
 *  Callers narrow `data` through a domain decoder (`isRestoreUsableSnapshot` / `hasSnapshotOccupantPayload`), never a cast. */
export interface Snapshot<TData = unknown> {
  id: string;
  rigId: RigId;
  kind: string;
  status: string;
  data: TData;
  /** When the store wrote the snapshot (the column's DEFAULT datetime('now')), as the store holds it, verbatim (workspaces-pocg.15). A decision
   *  reads it as it always has (parseSqliteUtcMs: a listing's ageMs, restore's strictly-newer fallback). */
  createdAt: TimeText;
}

/** A snapshot whose `data` has been verified structurally restore-usable by `isRestoreUsableSnapshotData`. */
export type RestoreUsableSnapshot = Snapshot<SnapshotData>;

/** Narrow a stored snapshot to `RestoreUsableSnapshot` through the domain usability check, never a cast. */
export function isRestoreUsableSnapshot(snapshot: Snapshot): snapshot is RestoreUsableSnapshot {
  return isRestoreUsableSnapshotData(snapshot.data);
}

/** The validated session row shape required by L2 occupant/recoverability checks (`usableSnapshotOrNull`, `deriveNodeLifecycleState`). */
export interface SnapshotOccupantSessionRow {
  id: string;
  nodeId: NodeId;
  status: string | null;
  resumeToken?: string | null | undefined;
  resumeType?: string | null | undefined;
  resumeProvenance?: string | null | undefined;
  resumeLastVerified?: string | null | undefined;
  resumeLastProbeStatus?: string | null | undefined;
  startupStatus?: string | null | undefined;
  startupCompletedAt?: string | null | undefined;
  freshStart?: boolean | null | undefined;
}

/** The minimal occupant/session fields of a stored snapshot required by L2 recoverability checks (`usableSnapshotOrNull`, `deriveNodeLifecycleState`). */
export interface SnapshotOccupantPayload {
  sessions: SnapshotOccupantSessionRow[];
  activeSessionIdByNode?: Record<string, string | null> | undefined;
}

/** A stored snapshot narrowed to carry L2 occupant/session fields. */
export type UsableOccupantSnapshot = Snapshot<SnapshotOccupantPayload>;

/** Pure domain decoder narrowing unknown stored snapshot JSON to `SnapshotOccupantPayload` (never a cast). */
export function isSnapshotOccupantPayload(data: unknown): data is SnapshotOccupantPayload {
  if (!isJsonRecord(data)) return false;
  const sessions: unknown = data["sessions"];
  if (!Array.isArray(sessions)) return false;
  for (const row of sessions) {
    if (!isJsonRecord(row)) return false;
    if (typeof row["id"] !== "string" || typeof row["nodeId"] !== "string") return false;
    const status = row["status"];
    if (status !== null && typeof status !== "string") return false;
    if (!hasValidSessionResumeIdentityFields(row)) return false;
  }
  const activeMap = data["activeSessionIdByNode"];
  if (activeMap !== undefined && !isValidActiveSessionIdMap(activeMap)) return false;
  return true;
}

/** Narrow a stored snapshot to `UsableOccupantSnapshot` through `isSnapshotOccupantPayload`, preserving object identity. */
export function hasSnapshotOccupantPayload(snapshot: Snapshot): snapshot is UsableOccupantSnapshot {
  return isSnapshotOccupantPayload(snapshot.data);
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
  nodeStartupContext?: Record<string, NodeStartupSnapshot | null> | undefined;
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
  resourceType?: string | undefined;
  mergeStrategy?: string | undefined;
  target?: string | undefined;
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
