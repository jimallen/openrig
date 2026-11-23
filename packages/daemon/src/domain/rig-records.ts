// RigRecords (workspaces-pocg.9 U12a-1a): the rig record's own atomic writes, in the domain's words.
//
// Each method is ONE per-question commit of the rig aggregate: the change to the record and the event that tells of it are stored together or
// not at all. The adapter owns the transaction and writes the event on the same connection (adapters/sqlite-rig-records.ts); a caller gets the
// persisted event back and tells its subscribers AFTER the commit. Nothing here opens, begins or commits a transaction for the caller.
//
// Not here yet: the edge, node and pod writes (U12a-2).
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

export interface RigRecords {
  /** Archive the rig record; the `rig.archived` event is stored only if the record changed. */
  archiveRig(rigId: RigId): Committed;
  /** Unarchive it unless a pda agent would end up driven by two seats (the repository owns that rule, checked in the same commit). */
  unarchiveRig(rigId: RigId): UnarchiveCommitted;
  /** Delete the rig record: the `rig.deleted` event is stored FIRST, then the record goes, in one commit (the event is the proof of the delete, kept in that order). */
  deleteRig(rigId: RigId): PersistedEvent;
  /** Record `to` as the rig's spec source; the `rig.spec_source_changed` event is stored only if it differs from what was recorded. */
  setSpecSource(rigId: RigId, to: string, audit: SpecSourceAudit): SpecSourceCommitted;
  /** TRANSITIONAL (deleted at U12d): whether this port writes on `handle`, the connection a domain class that opens its own transaction holds. */
  sharesConnectionWith(handle: object): boolean;
}
