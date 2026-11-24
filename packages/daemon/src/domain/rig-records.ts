// RigRecords (workspaces-pocg.9 U12a-1a): the rig record's own atomic writes, in the domain's words.
//
// Each method is ONE per-question commit of the rig aggregate: the change to the record and the event that tells of it are stored together or
// not at all. The adapter owns the transaction and writes the event on the same connection (adapters/sqlite-rig-records.ts); a caller gets the
// persisted event back and tells its subscribers AFTER the commit. Nothing here opens, begins or commits a transaction for the caller.
//
// The edge, node and pod writes joined in U12a-2. Still not here: the detach transaction, which also writes the session registry (U12d).
import type { NodeId } from "./node-id.js";
import type { RigId } from "./rig-id.js";
import type { RigRepository } from "./rig-repository.js";
import type { PersistedEvent } from "./types.js";

export type PdaConflicts = Extract<ReturnType<RigRepository["unarchiveRigUnlessPdaConflict"]>, { ok: false }>["conflicts"];

/** The committed change and its event; `event` is null when the commit changed nothing. */
export interface Committed { changed: boolean; event: PersistedEvent | null }

export type UnarchiveCommitted = { ok: true; changed: boolean; event: PersistedEvent | null } | { ok: false; conflicts: PdaConflicts };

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
  /** Archive the rig record; the `rig.archived` event is stored only if the record changed. */
  archiveRig(rigId: RigId): Committed;
  /** Unarchive it unless a pda agent would end up driven by two seats (the repository owns that rule, checked in the same commit). */
  unarchiveRig(rigId: RigId): UnarchiveCommitted;
  /** Delete the rig record: the `rig.deleted` event is stored FIRST, then the record goes, in one commit (the event is the proof of the delete, kept in that order). */
  deleteRig(rigId: RigId): PersistedEvent;
  /** Record `to` as the rig's spec source; the `rig.spec_source_changed` event is stored only if it differs from what was recorded. */
  setSpecSource(rigId: RigId, to: string, audit: SpecSourceAudit): SpecSourceCommitted;
  /** Add one edge; the `rig.edge_added` event is stored with it, or neither is. The caller has already checked the seats, the kind and the launch order. */
  addEdge(rigId: RigId, edge: EdgeToAdd): EdgeCommitted;
  /** Remove one seat's record: a `session.detached` event for each name in `detachedSessionNames` (in that order), then `node.removed`, then the
   *  node row goes, then `topology.roster_recorded` names the seats that remain, all in one commit. The events come back in storage order,
   *  for the caller to tell its subscribers after the commit. Killing the sessions and rerouting work is the caller's, before this. */
  removeNode(rigId: RigId, nodeId: NodeId, detachedSessionNames: readonly string[]): PersistedEvent[];
  /** Delete one pod's record: the `pod.deleted` event is stored first, then the pod goes, in one commit (its seats keep their rows, unpodded). */
  deletePod(rigId: RigId, podId: string): PersistedEvent;
  /** TRANSITIONAL (deleted at U12d): whether this port writes on `handle`, the connection a domain class that opens its own transaction holds. */
  sharesConnectionWith(handle: object): boolean;
  /** TRANSITIONAL (deleted at U12d): whether this port writes on the connection `repo` reads, so the composition root asks the port instead of reading `repo.db`. */
  servesRepository(repo: RigRepository): boolean;
}
