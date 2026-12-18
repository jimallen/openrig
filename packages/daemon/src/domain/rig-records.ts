// RigRecords (workspaces-pocg.9 U12a-1a): the rig record's own atomic writes, in the domain's words.
//
// Each method is ONE per-question commit of the rig aggregate: the change to the record and the event that tells of it are stored together or
// not at all. The adapter owns the transaction and writes the event on the same connection (adapters/sqlite-rig-records.ts); a caller gets the
// persisted event back and tells its subscribers AFTER the commit. Nothing here opens, begins or commits a transaction for the caller.
//
// The edge, node and pod writes joined in U12a-2. Still not here: the detach transaction, which also writes the session registry (U12d).
import type { NodeId } from "./node-id.js";
import type { RigId } from "./rig-id.js";
import type { PersistedEvent } from "./rig-event-types.js";
import type { WorkspaceSpec } from "./workspace/ports.js";


/** The committed change and its event; `event` is null when the commit changed nothing. */
export interface Committed { changed: boolean; event: PersistedEvent | null }

export interface UnarchiveCommitted { ok: true; changed: boolean; event: PersistedEvent | null }

/** Who changed a rig's recorded spec source, and on whose authority: the audit the event carries. */
export interface SpecSourceAudit {
  operator: string;
  operatorIdentity: "transport:v1" | "claimed:v1";
  authorizedBy: "operator_bearer" | "trusted_spec_root";
}

/** `from` is what was recorded before; `event` is null when `to` was already recorded and nothing changed. */
export interface SpecSourceCommitted { from: string | null; event: PersistedEvent | null }

/** One edge between two seats, as the `rig.edge_added` event tells of it: the seats by node id (the record) and by logical id (the event), and who asked. */
export interface EdgeToAdd {
  sourceId: NodeId;
  targetId: NodeId;
  kind: string;
  from: string;
  to: string;
  reason: string | null;
  operator: string | null;
}

export interface EdgeCommitted { edgeId: string; event: PersistedEvent }

export interface RigRecords {
  /** Archive the rig record and, in the same commit, revoke its seats' credentials as the seat-identity rule decides (clause 5 of
   *  seat-identity/seat-credential-revocation.ts, `rigArchiveRevocations`: reason "archived", only when the record changed). The `rig.archived`
   *  event is stored only if the record changed. The record, the revocations and the event are stored together or not at all. */
  archiveRig(rigId: RigId): Committed;
  /** Unarchive the rig and record the event in the same commit. */
  unarchiveRig(rigId: RigId): UnarchiveCommitted;
  /**
   * INV-RIG-RECORDS-HONEST-DELETE (workspaces-jjsga, F272): delete the rig record and store `rig.deleted`
   * in one commit ONLY when a row was actually deleted (`changes > 0`). When the rig is already absent,
   * returns `{ changed: false, event: null }` and appends zero events.
   */
  deleteRig(rigId: RigId): Committed;
  /** Record `to` as the rig's spec source; the `rig.spec_source_changed` event is stored only if it differs from what was recorded. */
  setSpecSource(rigId: RigId, to: string, audit: SpecSourceAudit): SpecSourceCommitted;
  /** Add one edge; the `rig.edge_added` event is stored with it, or neither is. The caller has already checked the seats, the kind and the launch order. */
  addEdge(rigId: RigId, edge: EdgeToAdd): EdgeCommitted;
  /**
   * INV-RIG-RECORDS-HONEST-DELETE (workspaces-jjsga, F272): remove one seat's record and store its
   * `session.detached` events, `node.removed`, and `topology.roster_recorded` in one commit ONLY when
   * the node row was actually deleted (`changes > 0`). When the node is already absent, returns `[]`
   * and appends zero events.
   */
  removeNode(rigId: RigId, nodeId: NodeId, detachedSessionNames: readonly string[]): PersistedEvent[];
  /**
   * INV-RIG-RECORDS-HONEST-DELETE (workspaces-jjsga, F272): delete one pod's record and store `pod.deleted`
   * in one commit ONLY when a row was actually deleted (`changes > 0`). When the pod is already absent,
   * returns `{ changed: false, event: null }` and appends zero events.
   */
  deletePod(rigId: RigId, podId: string): Committed;
  /** A rig up's import (workspaces-43k2.34): `topology.roster_recorded` naming the seats it materialized, then `rig.imported` for the spec,
   *  in one commit: both are stored or neither is. They come back in storage order for the caller to tell its subscribers after the commit. */
  recordImported(rigId: RigId, roster: readonly NodeId[], spec: ImportedSpec): PersistedEvent[];
  /** Record `workspace` as the rig's workspace block (workspaces-43k2.34): compared with what is recorded and written only if it differs, in
   *  one transaction. No event tells of it (none exists for a workspace). `changed` is false when it was already recorded. */
  setWorkspace(rigId: RigId, workspace: WorkspaceSpec): { changed: boolean };
}

/** The spec a rig was imported from, as `rig.imported` tells of it. */
export interface ImportedSpec { name: string; version: string }
