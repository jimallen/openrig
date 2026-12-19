import type { RigRefLookup } from "./rig-ref.js";
import type { StoredTime } from "./time-values.js";
import type { AgentsManagedBlockDestination, ClaudeManagedBlockFile } from "./managed-blocks.js";
import type { RigServicesRecord } from "./rig-services-types.js";
import type { ServicesProjectUsers } from "./services-project-successor.js";
import type { Rig, Node, Edge, RigWithRelations } from "./types.js";
import type { SessionSourceSpec } from "./session-source-types.js";
import type { Snapshot } from "./snapshot-repository.js";
import type { RigArchiveFilter, NodeOptions } from "./rig-repository.js";
import type { PiModelOverrides } from "./runner-vocabulary.js";
import type { PiSkillOverride } from "./provider/ports.js";
import type { LogicalId } from "./logical-id.js";
import type { RigId } from "./rig-id.js";
import type { NodeId } from "./node-id.js";
import type { ClaudeRetainedFields } from "./seat/ports.js";
import type { TaskRef } from "./seat-tasks/ports.js";

/** Resolved startup spec recorded on a seat after its configuration is read. */
export interface ResolvedSeatSpec {
  restorePolicy: string;
  resolvedSpecName: string;
  resolvedSpecVersion: string;
  resolvedSpecHash: string;
}

/** A services record as the repository stores it: the compose file already resolved against the rig root, the project name
 *  already chosen. */
/** A seat declaration the store must hold rather than silently skip, in the domain's words (workspaces-yn3o.2). */
export type StorableSeatDeclaration =
  | "askInModal" | "codeMode" | "chrome" | "taskRef" | "claudeConfigDir" | "envPassthrough" | "modelOverrides" | "linkOperatorModels" | "piSkills" | "remoteControl";

/** A JSON-valued declaration as stored: none (no row, nothing stored), a stored value that does not decode, or the decoded value. */
export type StoredJson = { readonly kind: "absent" } | { readonly kind: "undecodable" } | { readonly kind: "decoded"; readonly value: unknown };

/** A flag declaration as stored: none (no row, nothing stored), declared, or a damaged value. */
export type StoredFlag = "absent" | "declared" | "damaged";

export interface ServicesRecordWrite {
  kind: "compose";
  specJson: string;
  rigRoot: string;
  composeFile: string;
  projectName: string;
  latestReceiptJson: string | null;
}

/**
 * workspaces-yn3o.2: the rig repository's records, the outbound port RigRepository asks for rows. The repository holds the
 * policy (id mints, the pod same-rig guard, model-override and env-passthrough validation, the usable-snapshot rule, the
 * rig-creation hook, the services defaults); an adapter holds the statements. Rows come back as domain records.
 */
export interface RigRepositoryRecords {
  setNodeRestorePolicy(node: NodeId, policy: string): void;
  setNodeResolvedSpec(node: NodeId, spec: ResolvedSeatSpec): void;
  /** Reference lookup bound to this records adapter's connection. */
  readonly rigRefs: RigRefLookup;

  /** Stores a rig under an id the repository minted and returns it as stored. */
  insertRig(id: RigId, name: string, installRoot?: string): Rig;
  /** The rig a pod belongs to, or null when there is no such pod. */
  podRigOf(podId: string): RigId | null;
  /** Whether the store can hold a declaration (an older store cannot; the declarations that must not be silently skipped refuse without it). */
  canStore(declaration: StorableSeatDeclaration): boolean;
  /** Commit all writes for one node, rolling back if any write fails. */
  addNodeAtomically<T>(write: () => T): T;
  /** Stores a node's row under an id the repository minted. */
  insertNode(id: NodeId, rigId: RigId, logicalId: LogicalId, opts?: NodeOptions): void;
  /** A declaration stored only where its column exists (an older database skips it). */
  storeSessionSource(id: NodeId, sessionSource: SessionSourceSpec): void;
  storeEffort(id: NodeId, effort: string): void;
  storeRemoteControl(id: NodeId): void;
  storeChrome(id: NodeId): void;
  /** A declaration the repository has already checked the store can hold. */
  storeAskInModal(id: NodeId): void;
  storeCodeMode(id: NodeId, codeMode?: boolean): void;
  storeTaskRef(id: NodeId, taskRef: TaskRef): void;
  storeClaudeConfigDir(id: NodeId, claudeConfigDir: string): void;
  storeEnvPassthrough(id: NodeId, envPassthrough: string[]): void;
  storeModelOverrides(id: NodeId, normalized: PiModelOverrides): void;
  storeLinkOperatorModels(id: NodeId): void;
  storePiSkills(id: NodeId, skills: readonly PiSkillOverride[]): void;
  /** The node as stored. */
  nodeById(id: NodeId): Node;
  /** A node's stored model overrides, decoded; the repository judges the value. */
  storedModelOverrides(nodeId: NodeId): StoredJson;
  /** A node's stored pi.link_operator_models declaration. */
  storedLinkOperatorModels(nodeId: NodeId): StoredFlag;
  /** A node's stored pi.skills declaration, decoded; the repository judges the value. */
  storedPiSkills(nodeId: NodeId): StoredJson;
  /** A node's stored env_passthrough names, decoded; the repository judges the value. */
  storedEnvPassthrough(nodeId: NodeId): StoredJson;
  /** Rewrites a Pi seat's retained fields, already validated, in one write; false when no row matched. */
  writePiRetainedFields(nodeId: NodeId, fields: { envPassthrough: string[]; modelOverrides: PiModelOverrides | null; piLinkOperatorModels: boolean; piSkills?: readonly PiSkillOverride[] | null }): boolean;
  /** Update only `nodes.env_passthrough` (names only; empty clears to NULL), returning whether a row matched. */
  writeEnvPassthrough(nodeId: NodeId, envPassthrough: string[]): boolean;
  /** Rewrites a Claude Code seat's three retained declarations in one write; false when no row matched. */
  writeClaudeRetainedFields(nodeId: NodeId, fields: ClaudeRetainedFields): boolean;
  /** Stores an edge under an id the repository minted and returns it as stored. */
  insertEdge(id: string, rigId: RigId, sourceId: NodeId, targetId: NodeId, kind: string): Edge;
  /** A rig's latest snapshot, or null when it has none or the latest one's data is not JSON. */
  latestSnapshotOf(rigId: RigId): Snapshot | null;
  /** Every rig's latest snapshot whose data is JSON. */
  latestSnapshotOfEachRig(): Snapshot[];
  /** Whether a rig row exists. */
  rigExists(rigId: RigId): boolean;
  /** Stores (inserts or replaces) a rig's services record and returns it as stored, or null when it cannot be read back. */
  upsertServicesRecord(rigId: RigId, record: ServicesRecordWrite): RigServicesRecord | null;

  /** Canonical bundle materialization folder, independent of seats' working directories. */
  getRigInstallRoot(rigId: RigId): string | null;
  /** OF-32: record where this rig's spec came from, as the operator named it (a library link keeps its
   *  link spelling). Resolved again at each use; never a substitute for the startup context itself. */
  setRigSpecSource(rigId: RigId, specSourcePath: string): void;
  /** OF-32: the recorded spec source, or null when none was recorded (older rigs, specs without a file). */
  getRigSpecSource(rigId: RigId): string | null;
  /**
   * PL-007 Workspace Primitive — persist the typed workspace block on the
   * rigs row. Stored as JSON in `workspace_json` (migration 038). Pass
   * null to clear. Older test fixtures that bypass the canonical migration
   * list don't have the column; setter is a no-op in that case (the
   * caller's contract is "best-effort persistence"). Whoami / node-inventory
   * read this column to surface the rig's workspace block alongside cwd.
   */
  setRigWorkspace(rigId: RigId, workspace: import("./workspace/ports.js").WorkspaceSpec | null): void;
  /** PL-007 — read the persisted workspace block for a rig. */
  getRigWorkspace(rigId: RigId): import("./workspace/ports.js").WorkspaceSpec | null;
  /** OF-278: the rig's `question_policy.auto_answer_after`, in minutes (0 = off). null clears it back to the default wait. */
  setRigQuestionAutoAnswerMinutes(rigId: RigId, minutes: number | null): void;
  /** The stored wait in minutes, or null for the default. */
  getRigQuestionAutoAnswerMinutes(rigId: RigId): number | null;
  setRigNonInterruptive(rigId: RigId, enabled: boolean): void;
  /** workspaces-mo3k: the continuity of the node's CURRENT occupant, as its launch computed it. A fork launch records 'forked' when
   *  it begins; any other harness launch clears it then (null: no stale stamp survives a launch that fails) and records the outcome
   *  when it succeeds, so 'forked' means the current occupant was forked (sl1's fork-only rule reads it). The handover and
   *  lifecycle services record their own outcomes. */
  recordNodeContinuityOutcome(nodeId: NodeId, outcome: "resumed" | "fresh" | "forked" | "rebuilt" | null): void;
  getRigNonInterruptive(rigId: RigId): boolean;
  /** OPR.0.4.8.3 Seam B — persist a rig's attached permission_policy REF (builtin:<name> or a
   *  spec-relative custom path), or null to clear. Mirrors setRigWorkspace (migration 056). */
  setRigPermissionPolicy(rigId: RigId, permissionPolicy: string | null): void;
  /** OPR.0.4.8.3 Seam B — read the persisted rig-level permission_policy REF (null when none). */
  getRigPermissionPolicy(rigId: RigId): string | null;
  /** #25 — persist the rig's selected Claude managed-block file (migration 085), or null for
   *  the CLAUDE.md default. Mirrors setRigPermissionPolicy. */
  setRigClaudeManagedBlockFile(rigId: RigId, file: ClaudeManagedBlockFile | null): void;
  /** #25 — the rig's selected Claude managed-block file, or null when it uses the default. */
  getRigClaudeManagedBlockFile(rigId: RigId): ClaudeManagedBlockFile | null;
  /** #64 — persist the rig's selected Codex or Pi managed-block destination (`AGENTS.md` or `seat_home`). */
  setRigManagedBlockDestination(rigId: RigId, runtime: "codex" | "pi", destination: AgentsManagedBlockDestination | null): void;
  /** #64 — the rig's selected Codex or Pi managed-block destination, or null for the AGENTS.md default. */
  getRigManagedBlockDestination(rigId: RigId, runtime: "codex" | "pi"): AgentsManagedBlockDestination | null;
  /** Seam B Guard-F1 — persist the RIG-level resolved attachment provenance (migration 058).
   *  declaringDir = the ORIGINAL declaring RigSpec dir; consumers must never re-resolve the
   *  raw relative ref against an unrelated operation root. No-op on pre-058 fixture DBs. */
  setRigPolicyProvenance(
    rigId: RigId,
    provenance: {
      origin: "builtin" | "custom" | "deliberate_none";
      resolvedTarget: string | null;
      declaringDir: string | null;
      launchPosture: "floor" | "full_bypass" | "auto";
    },
  ): void;
  /** Seam B Guard-F1 — read the rig-level resolved attachment provenance (null when none). */
  getRigPolicyProvenance(rigId: RigId): {
    origin: "builtin" | "custom" | "deliberate_none";
    resolvedTarget: string | null;
    declaringDir: string | null;
    launchPosture: "floor" | "full_bypass" | "auto";
    /** the raw rig ref (056) alongside, for re-validation */
    rigRef: string | null;
  } | null;
  /** OPR.0.4.8.3 Seam B (R2, dev-guard ruling) — persist a node's RESOLVED policy attachment
   *  provenance (restart-stable: origin + resolved target + declaring dir + launch posture).
   *  Builtins carry resolvedTarget=null until the packaging leg's canonical path is ruled
   *  (PM lane c76c7153) — never a `builtin:<name>` echo. No-op on pre-057 fixture DBs. */
  setNodePolicyProvenance(
    nodeId: NodeId,
    provenance: {
      origin: "builtin" | "custom" | "deliberate_none";
      resolvedTarget: string | null;
      declaringDir: string | null;
      launchPosture: "floor" | "full_bypass" | "auto";
    },
  ): void;
  /** Seam B (R2) — read a node's persisted policy provenance; null when none attached
   *  (or pre-057 DB). Restore consumers re-derive posture from this without the spec. */
  getNodePolicyProvenance(nodeId: NodeId): {
    origin: "builtin" | "custom" | "deliberate_none";
    resolvedTarget: string | null;
    declaringDir: string | null;
    launchPosture: "floor" | "full_bypass" | "auto";
    /** The node's own raw ref (member-level; null when the attachment came from the rig). */
    nodeRef: string | null;
  } | null;
  /** S5 (OPR.0.5.4.7) — the first supported nodes.model write (the inventory was insert-only;
   *  KI-5.3-9). Every managed resume/successor launch reads node.model at call time, so this
   *  UPDATE is the complete persistence half of set-model. Returns whether a row changed. */
  setNodeModel(nodeId: NodeId, model: string): boolean;
  setNodeEffort(nodeId: NodeId, effort: string): boolean;
  /** Declare (true) or withdraw (false) the seat's Claude Code Remote Control. A relaunch from the spec
   *  writes the member's current declaration, so a spec change takes effect on the next launch. */
  setNodeRemoteControl(nodeId: NodeId, remoteControl: boolean): boolean;
  setNodeChrome(nodeId: NodeId, chrome: boolean): boolean;
  /** Declare (true) or withdraw (false) the seat's ask-in-modal guard, like setNodeRemoteControl: a relaunch from the
   *  spec writes the member's current declaration, so a spec change takes effect on the next launch. */
  setNodeAskInModal(nodeId: NodeId, askInModal: boolean): boolean;
  /** Persist a seat's Code Mode declaration: `true` -> 1, `false` -> 0 (explicit opt-out), `null` -> NULL (undeclared / default-on). */
  setNodeCodeMode(nodeId: NodeId, codeMode: boolean | null): boolean;
  /** Read a seat's tri-state `nodes.code_mode` declaration (`true` for 1, `false` for 0, `null` for NULL/missing column). */
  getNodeCodeModeDeclaration(nodeId: NodeId): boolean | null;
  /** A Claude Code seat's three retained launch declarations as every launch reads them (1 = declared; NULL or a missing column = not). */
  getNodeClaudeRetainedFields(nodeId: NodeId): { remoteControl: boolean; askInModal: boolean; codeMode: boolean; chrome: boolean };
  /**
   * `rig seat apply-spec`: rewrite a seat's agent_ref and profile to what its spec member declares, in one UPDATE. Returns
   * false when no row matched, so the caller's transaction rolls back rather than report a write.
   */
  setNodeIdentityRefs(nodeId: NodeId, refs: { agentRef: string | null; profile: string | null }): boolean;
  /** Write (canonical path) or clear (null) the seat's own Claude config home. Returns false when the column
   *  isn't available or no row matched, so a caller never reports a change from it. */
  setNodeClaudeConfigDir(nodeId: NodeId, dir: string | null): boolean;
  /** The seat's own Claude config home, or null (the daemon's own selection). */
  getNodeClaudeConfigDir(nodeId: NodeId): string | null;
  /** OPR.0.7.0.7: write or clear (null) a seat's explicit effort choice. Returns false when
   *  the column isn't available or no row matched, so a caller never reports a change from it. */
  setNodeEffortChoice(nodeId: NodeId, choice: string | null): boolean;
  clearNodeEffort(nodeId: NodeId): boolean;
  getRig(rigId: RigId): RigWithRelations | null;
  listRigs(filter?: RigArchiveFilter, observe?: import("./request-phase-observer.js").QueryObservation): Rig[];
  findRigsByName(name: string): Rig[];
  /** A rig ref that is an id OR a name (`--rig <ref>`, a restore source): the text is looked up as an id and is never branded itself. The id of a hit
   *  is the stored row's (a RigId from the persistence boundary); a name finds nothing here and the caller goes on to look it up as a name. */
  findRigByIdText(ref: string): { rig: Rig; archived: boolean } | null;
  /** #174: seat-ref resolution sees only unarchived rigs, as default reads do since migration 042. */
  findUnarchivedRigsByName(name: string): Rig[];
  getRigSummaries(filter?: RigArchiveFilter): { id: RigId; name: string; nodeCount: number; latestSnapshotAt: StoredTime | null; latestSnapshotId: string | null; hasServices: boolean; archivedAt: StoredTime | null }[];
  /**
   * OPR.0.3.3.19 - soft-archive a rig: sets `archived_at`. The rigs row,
   * topology rows, and snapshots are all RETAINED (this is NOT the delete
   * path - contrast deleteRig). Returns false if the rig was already archived.
   */
  archiveRig(rigId: RigId): boolean;
  /** OPR.0.3.3.19 - reverse archive: clears `archived_at`. Returns false if not archived. */
  unarchiveRig(rigId: RigId): boolean;
  /** Delete a rig row. Returns true only when a row was deleted (`changes > 0`). */
  deleteRig(rigId: RigId): boolean;
  /** Delete a node row. Returns true only when a row was deleted (`changes > 0`). */
  deleteNode(nodeId: NodeId): boolean;
  /** workspaces-43k2.4.4: the facts a services teardown decides on (services-project-successor.ts): the rig being torn down and every other
   *  rig whose services record names `projectName`, each with its name, archive state and creation order; "unreadable" when they cannot
   *  be read, never a guess. */
  readServicesProjectUsers(rigId: RigId, projectName: string): ServicesProjectUsers;
  getServicesRecord(rigId: RigId): RigServicesRecord | null;
  updateServicesReceipt(rigId: RigId, latestReceiptJson: string | null): RigServicesRecord | null;
}
