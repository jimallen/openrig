import type { StoredTime } from "./time-values.js";
import { resolveActiveOccupantRow } from "./active-occupant.js";
import { resolve } from "node:path";
import { ulid } from "ulid";
import { deriveComposeProjectName } from "./compose-project-name.js";
import type { AgentsManagedBlockDestination, ClaudeManagedBlockFile } from "./managed-blocks.js";
import type { RigServicesRecord } from "./rig-services-types.js";
import type { ServicesProjectUsers } from "./services-project-successor.js";
import type { Rig, Node, Edge, RigWithRelations } from "./types.js";
import type { SessionSourceSpec } from "./session-source-types.js";
import type { ResolvedSeatSpec, RigRepositoryRecords } from "./rig-repository-records.js";
import type { Snapshot } from "./snapshot-repository.js";
import { piEnvPassthroughRefusal, PI_ENV_PASSTHROUGH_MAX, normalizePiModelOverrides, piModelOverridesErrors, type PiModelOverrides } from "./runner-vocabulary.js";
import { normalizePiSkills, piSkillsErrors, type PiSkillOverride } from "./provider/pi/pi-skills.js";
import type { LogicalId } from "./logical-id.js";
import { type RigId, rigId as mintRigId } from "./rig-id.js";
import { nodeId as mintNodeId, type NodeId } from "./node-id.js";
import type { ClaudeRetainedFields, PiRetainedFields } from "./seat/seat-writer.js";
import type { TaskRef } from "./seat-tasks/seat-tasks.js";
import type { RigRefLookup } from "./rig-ref.js";

/** OPR.0.5.7.1: a snapshot is usable iff at least one node RESOLVES to an active occupant carrying a token (the same
 *  four-way ladder execution consumes). A present-null/missing-key/dangling relation never counts: a historical token on a
 *  non-occupant row must not read as recoverable. The single source of the rule for the single-rig and all-rigs reads. */
export function usableSnapshotOrNull(snapshot: Snapshot | null): Snapshot | null {
  if (!snapshot) return null;
  const data = snapshot.data;
  const sessions = data.sessions ?? [];
  const nodeIds = [...new Set(sessions.map((s) => s.nodeId))];
  const hasResolvedOccupantToken = nodeIds.some((nodeId) => {
    const resolution = resolveActiveOccupantRow(sessions, data.activeSessionIdByNode, nodeId);
    return resolution.kind === "resolved"
      && typeof resolution.session.resumeToken === "string"
      && resolution.session.resumeToken.length > 0;
  });
  return hasResolvedOccupantToken ? snapshot : null;
}

/**
 * OPR.0.3.3.19 - rig archive read filter. Default daemon reads EXCLUDE archived
 * rigs; explicit modes opt in. Mirrors the stream-items `--include-archived`
 * precedent (stream-store.list).
 */
export interface RigArchiveFilter {
  /** include both active and archived rigs */
  includeArchived?: boolean;
  /** return ONLY archived rigs */
  archivedOnly?: boolean;
}

/**
 * SQL condition fragment for the archive filter on a column (e.g. "archived_at"
 * or the aliased "r.archived_at"). Returns null when no filter applies
 * (includeArchived = include everything). Default (no filter) excludes archived.
 */
export function archiveWhereClause(col: string, filter?: RigArchiveFilter): string | null {
  if (filter?.archivedOnly) return `${col} IS NOT NULL`;
  if (filter?.includeArchived) return null;
  return `${col} IS NULL`;
}

export interface NodeOptions {
  role?: string | undefined;
  runtime?: string | undefined;
  model?: string | undefined;
  effort?: string | undefined;
  /** `remote_control: true` on the member: persisted so restore and successor launches know it. */
  remoteControl?: boolean | undefined;
  chrome?: boolean | undefined;
  /** `ask_in_modal: true` on the member: persisted so restore and successor launches know it. */
  askInModal?: boolean | undefined;
  /** `code_mode: true` on the member: persisted so restore, handover and the resume probe know it. */
  codeMode?: boolean | undefined;
  /** workspaces-gy8r: the task the add_member gate admitted this seat for (nodes.task_ref). Absent for a seat a spec path created. */
  taskRef?: TaskRef;
  /** The seat's own Claude config home, already canonical (claude-config-dir.ts): persisted as nodes.claude_config_dir. */
  claudeConfigDir?: string;
  /** A Pi seat's extra environment names (spec `env_passthrough`): persisted as nodes.env_passthrough. */
  envPassthrough?: string[] | undefined;
  /** A Pi seat's model overrides (spec `model_overrides`): persisted as nodes.model_overrides (JSON text). */
  modelOverrides?: PiModelOverrides | undefined;
  /** A Pi seat's `pi.link_operator_models` (OF-279): persisted as nodes.pi_link_operator_models (1; NULL = not declared). */
  piLinkOperatorModels?: boolean | undefined;
  /** A Pi seat's `pi.skills` (workspaces-sgwi): persisted as nodes.pi_skills (JSON array; NULL = not declared). */
  piSkills?: readonly PiSkillOverride[] | undefined;
  codexConfigProfile?: string | undefined;
  /** OPR.0.4.8.3 Seam B: per-seat permission_policy REF (builtin:<name> or spec-relative path). */
  permissionPolicy?: string | undefined;
  cwd?: string | undefined;
  surfaceHint?: string | undefined;
  workspace?: string | undefined;
  restorePolicy?: string | undefined;
  packageRefs?: string[] | undefined;
  podId?: string | undefined;
  agentRef?: string;
  profile?: string;
  label?: string | undefined;
  sessionSource?: SessionSourceSpec | undefined;
  resolvedSpecName?: string;
  resolvedSpecVersion?: string;
  resolvedSpecHash?: string;
}

/** OF-45: a node's saved package list. A damaged column (not JSON, or not a list of strings) reads as no packages WITH
 *  the reason, so it never passes for a real empty list: getRig still loads (every route that loads the rig, node-detail
 *  included) and the callers that depend on the value refuse on the reason. NULL / empty column = none, no reason. */
export function readSavedPackageRefs(text: string | null | undefined): { value: string[]; unreadable?: string } {
  if (!text) return { value: [] };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { value: [], unreadable: "package_refs is not JSON" }; }
  if (parsed === null) return { value: [] };
  return Array.isArray(parsed) && parsed.every((ref) => typeof ref === "string")
    ? { value: parsed }
    : { value: [], unreadable: "package_refs is not a list of strings" };
}

/** OF-45: a node's saved session source. A damaged column (not JSON, or not an object) reads as no source WITH the
 *  reason; a literal JSON null is the real "no source". */
export function readSavedSessionSource(text: string | null | undefined): { value: SessionSourceSpec | null; unreadable?: string } {
  if (!text) return { value: null };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { value: null, unreadable: "session_source_json is not JSON" }; }
  if (parsed === null) return { value: null };
  return typeof parsed === "object" && !Array.isArray(parsed)
    ? { value: parsed as SessionSourceSpec }
    : { value: null, unreadable: "session_source_json is not an object" };
}

export class RigRepository {
  private readonly records: RigRepositoryRecords;
  setNodeRestorePolicy(node: NodeId, policy: string): void { this.records.setNodeRestorePolicy(node, policy); }
  setNodeResolvedSpec(node: NodeId, spec: ResolvedSeatSpec): void { this.records.setNodeResolvedSpec(node, spec); }
  /** OPR.0.5.6.24 — born-armed (advisor-ruled birth-property principle):
   *  protection arms in the same act that creates the rig. Wired at startup;
   *  optional so repo construction stays dependency-free. */
  onRigCreated?: (rig: Rig) => void;
  constructor(records: RigRepositoryRecords) {
    this.records = records;
  }

  /** Advice lookup carried by the records adapter on its guarded connection. */
  get rigRefs(): RigRefLookup { return this.records.rigRefs; }

  createRig(name: string, installRoot?: string): Rig {
    const id = mintRigId(ulid());
    const rig = this.records.insertRig(id, name, installRoot);
    this.onRigCreated?.(rig);
    return rig;
  }

  /** Canonical bundle materialization folder, independent of seats' working directories. */
  getRigInstallRoot(rigId: RigId): string | null {
    return this.records.getRigInstallRoot(rigId);
  }

  /** OF-32: record where this rig's spec came from, as the operator named it (a library link keeps its
   *  link spelling). Resolved again at each use; never a substitute for the startup context itself. */
  setRigSpecSource(rigId: RigId, specSourcePath: string): void {
    return this.records.setRigSpecSource(rigId, specSourcePath);
  }

  /** OF-32: the recorded spec source, or null when none was recorded (older rigs, specs without a file). */
  getRigSpecSource(rigId: RigId): string | null {
    return this.records.getRigSpecSource(rigId);
  }

  /**
   * PL-007 Workspace Primitive — persist the typed workspace block on the
   * rigs row. Stored as JSON in `workspace_json` (migration 038). Pass
   * null to clear. Older test fixtures that bypass the canonical migration
   * list don't have the column; setter is a no-op in that case (the
   * caller's contract is "best-effort persistence"). Whoami / node-inventory
   * read this column to surface the rig's workspace block alongside cwd.
   */
  setRigWorkspace(rigId: RigId, workspace: import("./workspace/workspace-spec-types.js").WorkspaceSpec | null): void {
    return this.records.setRigWorkspace(rigId, workspace);
  }

  /** PL-007 — read the persisted workspace block for a rig. */
  getRigWorkspace(rigId: RigId): import("./workspace/workspace-spec-types.js").WorkspaceSpec | null {
    return this.records.getRigWorkspace(rigId);
  }

  /** OF-278: the rig's `question_policy.auto_answer_after`, in minutes (0 = off). null clears it back to the default wait. */
  setRigQuestionAutoAnswerMinutes(rigId: RigId, minutes: number | null): void {
    return this.records.setRigQuestionAutoAnswerMinutes(rigId, minutes);
  }

  /** The stored wait in minutes, or null for the default. */
  getRigQuestionAutoAnswerMinutes(rigId: RigId): number | null {
    return this.records.getRigQuestionAutoAnswerMinutes(rigId);
  }

  setRigNonInterruptive(rigId: RigId, enabled: boolean): void {
    return this.records.setRigNonInterruptive(rigId, enabled);
  }

  /** workspaces-mo3k: the continuity of the node's CURRENT occupant, as its launch computed it. A fork launch records 'forked' when
   *  it begins; any other harness launch clears it then (null: no stale stamp survives a launch that fails) and records the outcome
   *  when it succeeds, so 'forked' means the current occupant was forked (sl1's fork-only rule reads it). The handover and
   *  lifecycle services record their own outcomes. */
  recordNodeContinuityOutcome(nodeId: NodeId, outcome: "resumed" | "fresh" | "forked" | "rebuilt" | null): void {
    return this.records.recordNodeContinuityOutcome(nodeId, outcome);
  }

  getRigNonInterruptive(rigId: RigId): boolean {
    return this.records.getRigNonInterruptive(rigId);
  }

  /** OPR.0.4.8.3 Seam B — persist a rig's attached permission_policy REF (builtin:<name> or a
   *  spec-relative custom path), or null to clear. Mirrors setRigWorkspace (migration 056). */
  setRigPermissionPolicy(rigId: RigId, permissionPolicy: string | null): void {
    return this.records.setRigPermissionPolicy(rigId, permissionPolicy);
  }

  /** OPR.0.4.8.3 Seam B — read the persisted rig-level permission_policy REF (null when none). */
  getRigPermissionPolicy(rigId: RigId): string | null {
    return this.records.getRigPermissionPolicy(rigId);
  }

  /** #25 — persist the rig's selected Claude managed-block file (migration 085), or null for
   *  the CLAUDE.md default. Mirrors setRigPermissionPolicy. */
  setRigClaudeManagedBlockFile(rigId: RigId, file: ClaudeManagedBlockFile | null): void {
    return this.records.setRigClaudeManagedBlockFile(rigId, file);
  }

  /** #25 — the rig's selected Claude managed-block file, or null when it uses the default. */
  getRigClaudeManagedBlockFile(rigId: RigId): ClaudeManagedBlockFile | null {
    return this.records.getRigClaudeManagedBlockFile(rigId);
  }

  /** #64 — persist the rig's selected Codex or Pi managed-block destination (`AGENTS.md` or `seat_home`). */
  setRigManagedBlockDestination(rigId: RigId, runtime: "codex" | "pi", destination: AgentsManagedBlockDestination | null): void {
    return this.records.setRigManagedBlockDestination(rigId, runtime, destination);
  }

  /** #64 — the rig's selected Codex or Pi managed-block destination, or null for the AGENTS.md default. */
  getRigManagedBlockDestination(rigId: RigId, runtime: "codex" | "pi"): AgentsManagedBlockDestination | null {
    return this.records.getRigManagedBlockDestination(rigId, runtime);
  }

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
  ): void {
    return this.records.setRigPolicyProvenance(rigId, provenance);
  }

  /** Seam B Guard-F1 — read the rig-level resolved attachment provenance (null when none). */
  getRigPolicyProvenance(rigId: RigId): {
    origin: "builtin" | "custom" | "deliberate_none";
    resolvedTarget: string | null;
    declaringDir: string | null;
    launchPosture: "floor" | "full_bypass" | "auto";
    /** the raw rig ref (056) alongside, for re-validation */
    rigRef: string | null;
  } | null {
    return this.records.getRigPolicyProvenance(rigId);
  }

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
  ): void {
    return this.records.setNodePolicyProvenance(nodeId, provenance);
  }

  /** Seam B (R2) — read a node's persisted policy provenance; null when none attached
   *  (or pre-057 DB). Restore consumers re-derive posture from this without the spec. */
  getNodePolicyProvenance(nodeId: NodeId): {
    origin: "builtin" | "custom" | "deliberate_none";
    resolvedTarget: string | null;
    declaringDir: string | null;
    launchPosture: "floor" | "full_bypass" | "auto";
    /** The node's own raw ref (member-level; null when the attachment came from the rig). */
    nodeRef: string | null;
  } | null {
    return this.records.getNodePolicyProvenance(nodeId);
  }

  addNode(rigId: RigId, logicalId: LogicalId, opts?: NodeOptions): Node {
    // Same-rig guard for podId
    if (opts?.podId) {
      const podRigId = this.records.podRigOf(opts.podId);
      if (podRigId === null) throw new Error(`Pod not found: ${opts.podId}`);
      if (podRigId !== rigId) throw new Error("Pod belongs to a different rig");
    }

    const id = mintNodeId(ulid());
    this.records.insertNode(id, rigId, logicalId, opts);

    if (opts?.sessionSource) this.records.storeSessionSource(id, opts.sessionSource);

    if (opts?.effort) this.records.storeEffort(id, opts.effort);

    if (opts?.remoteControl) this.records.storeRemoteControl(id);
    if (opts?.chrome) {
      if (!this.records.canStore("chrome")) throw new Error("nodes.chrome is missing; the Chrome declaration cannot be stored");
      this.records.storeChrome(id);
    }

    if (opts?.askInModal) {
      // No silent skip: a seat whose declaration was not stored would lose its guard at the next restore.
      if (!this.records.canStore("askInModal")) throw new Error("nodes.ask_in_modal is missing (migration 131 has not run); the seat's ask_in_modal declaration cannot be stored");
      this.records.storeAskInModal(id);
    }

    if (opts?.codeMode) {
      // No silent skip: a Code Mode seat whose declaration was not stored would be resumed without the variable, and exit.
      if (!this.records.canStore("codeMode")) throw new Error("nodes.code_mode is missing (migration 133 has not run); the seat's code_mode declaration cannot be stored");
      this.records.storeCodeMode(id);
    }

    if (opts?.taskRef !== undefined) {
      // No silent skip: an admitted seat whose task was not stored would look like a seat no task admitted.
      if (!this.records.canStore("taskRef")) throw new Error("nodes.task_ref is missing (migration 139 has not run); the seat's task cannot be stored");
      this.records.storeTaskRef(id, opts.taskRef);
    }

    if (opts?.claudeConfigDir) {
      // No silent skip: a seat whose home was not stored would launch on the daemon's account.
      if (!this.records.canStore("claudeConfigDir")) throw new Error("nodes.claude_config_dir is missing (migration 129 has not run); the seat's Claude config home cannot be stored");
      this.records.storeClaudeConfigDir(id, opts.claudeConfigDir);
    }

    if (opts?.envPassthrough && opts.envPassthrough.length > 0) {
      // No silent skip: a seat whose names were not stored would launch without the variables its spec names.
      if (!this.records.canStore("envPassthrough")) throw new Error("nodes.env_passthrough is missing (migration 120 has not run); the env_passthrough names cannot be stored");
      this.records.storeEnvPassthrough(id, opts.envPassthrough);
    }

    if (opts?.modelOverrides !== undefined) {
      // No silent skip, no silent repair: a seat whose overrides were not stored would launch with the window the
      // model has by default, and a malformed value stored would be refused at every launch.
      const normalized = normalizePiModelOverrides(opts.modelOverrides);
      if (!normalized) throw new Error(`model_overrides is not valid: ${piModelOverridesErrors(opts.modelOverrides).join("; ")}`);
      if (!this.records.canStore("modelOverrides")) throw new Error("nodes.model_overrides is missing (migration 126 has not run); the model_overrides cannot be stored");
      this.records.storeModelOverrides(id, normalized);
    }

    if (opts?.piLinkOperatorModels === true) {
      // No silent skip: a seat whose declaration was not stored would launch without the models link its spec asks for.
      if (!this.records.canStore("linkOperatorModels")) throw new Error("nodes.pi_link_operator_models is missing (migration 127 has not run); pi.link_operator_models cannot be stored");
      this.records.storeLinkOperatorModels(id);
    }

    if (opts?.piSkills !== undefined) {
      const normalized = normalizePiSkills(opts.piSkills);
      if (!normalized) throw new Error(`pi.skills is not valid: ${piSkillsErrors(opts.piSkills).join("; ")}`);
      if (!this.records.canStore("piSkills")) throw new Error("nodes.pi_skills is missing (migration 147 has not run); pi.skills cannot be stored");
      this.records.storePiSkills(id, normalized);
    }

    return this.records.nodeById(id);
  }

  /** S5 (OPR.0.5.4.7) — the first supported nodes.model write (the inventory was insert-only;
   *  KI-5.3-9). Every managed resume/successor launch reads node.model at call time, so this
   *  UPDATE is the complete persistence half of set-model. Returns whether a row changed. */
  setNodeModel(nodeId: NodeId, model: string): boolean {
    return this.records.setNodeModel(nodeId, model);
  }

  /** A Pi seat's stored model overrides (spec `model_overrides`), or undefined when it has none. Unlike the env names this
   *  FAILS LOUD: a stored value that is not valid throws, so the launch that asks refuses instead of starting a seat with
   *  a window other than the one its spec stated. */
  getNodeModelOverrides(nodeId: NodeId): PiModelOverrides | undefined {
    if (!this.records.canStore("modelOverrides")) return undefined;
    const stored = this.records.storedModelOverrides(nodeId);
    if (stored.kind === "absent") return undefined;
    if (stored.kind === "undecodable") throw new Error(`nodes.model_overrides for node ${nodeId} is not JSON; repair the row or re-declare model_overrides`);
    const parsed = stored.value;
    const normalized = normalizePiModelOverrides(parsed);
    if (!normalized) throw new Error(`nodes.model_overrides for node ${nodeId} is not valid (${piModelOverridesErrors(parsed).join("; ")}); repair the row or re-declare model_overrides`);
    return normalized;
  }

  /** Whether a Pi seat's spec declares `pi.link_operator_models` (OF-279). A missing column or a NULL reads false (nothing is
   *  linked); a stored value other than 1 is a damaged row and FAILS LOUD, so that launch refuses instead of starting a seat
   *  without the link its spec asked for. */
  getNodeLinkOperatorModels(nodeId: NodeId): boolean {
    if (!this.records.canStore("linkOperatorModels")) return false;
    const stored = this.records.storedLinkOperatorModels(nodeId);
    if (stored === "absent") return false;
    if (stored === "damaged") throw new Error(`nodes.pi_link_operator_models for node ${nodeId} is not 1; repair the row or re-declare pi.link_operator_models`);
    return true;
  }

  /** A Pi seat's stored `pi.skills` override list (workspaces-sgwi), or undefined when absent. Fails loud on a damaged row. */
  getNodePiSkills(nodeId: NodeId): readonly PiSkillOverride[] | undefined {
    if (!this.records.canStore("piSkills")) return undefined;
    const stored = this.records.storedPiSkills(nodeId);
    if (stored.kind === "absent") return undefined;
    if (stored.kind === "undecodable") throw new Error(`nodes.pi_skills for node ${nodeId} is not JSON; repair the row or re-declare pi.skills`);
    const normalized = normalizePiSkills(stored.value);
    if (!normalized) throw new Error(`nodes.pi_skills for node ${nodeId} is not valid (${piSkillsErrors(stored.value).join("; ")}); repair the row or re-declare pi.skills`);
    return normalized;
  }

  /** A Pi seat's extra environment names, as its launch passes them to the runner. Fails closed: a missing
   *  column, a NULL, or anything that is not a JSON array of names reads as none (the baseline only), and an
   *  individual name the runner would refuse is left out. Names only; values come from the seat pane at launch. */
  getNodeEnvPassthrough(nodeId: NodeId): string[] {
    if (!this.records.canStore("envPassthrough")) return [];
    const stored = this.records.storedEnvPassthrough(nodeId);
    if (stored.kind !== "decoded") return [];
    const parsed = stored.value;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((name): name is string => typeof name === "string" && piEnvPassthroughRefusal(name) === null)
      .slice(0, PI_ENV_PASSTHROUGH_MAX);
  }

  /**
   * OF-283: rewrite a Pi seat's three retained spec fields in one UPDATE (`rig seat apply-spec` on a Pi seat; a Claude Code
   * seat's remote_control and ask_in_modal go through setNodeClaudeRetainedFields below). A value that is absent clears
   * the retained one (NULL), the same as a node created without it. No silent skip: a missing column throws, so the caller's
   * transaction rolls back rather than store two of three. The values are re-validated here with the validators addNode uses.
   */
  setNodePiRetainedFields(nodeId: NodeId, fields: PiRetainedFields): boolean {
    for (const [declaration, column] of [["envPassthrough", "env_passthrough"], ["modelOverrides", "model_overrides"], ["linkOperatorModels", "pi_link_operator_models"]] as const) {
      if (!this.records.canStore(declaration)) throw new Error(`nodes.${column} is missing; the retained spec fields cannot be stored`);
    }
    if (fields.piSkills !== undefined && !this.records.canStore("piSkills")) {
      throw new Error("nodes.pi_skills is missing; the retained spec fields cannot be stored");
    }
    for (const name of fields.envPassthrough) {
      const refusal = piEnvPassthroughRefusal(name);
      if (refusal) throw new Error(`env_passthrough ${name} ${refusal}`);
    }
    if (fields.envPassthrough.length > PI_ENV_PASSTHROUGH_MAX) throw new Error(`env_passthrough: at most ${PI_ENV_PASSTHROUGH_MAX} names`);
    const overrides = fields.modelOverrides === undefined ? null : normalizePiModelOverrides(fields.modelOverrides);
    if (fields.modelOverrides !== undefined && !overrides) throw new Error(`model_overrides is not valid: ${piModelOverridesErrors(fields.modelOverrides).join("; ")}`);
    const piSkills = fields.piSkills === undefined ? null : normalizePiSkills(fields.piSkills);
    if (fields.piSkills !== undefined && !piSkills) throw new Error(`pi.skills is not valid: ${piSkillsErrors(fields.piSkills).join("; ")}`);
    if (piSkills !== null && !this.records.canStore("piSkills")) throw new Error("nodes.pi_skills is missing (migration 147 has not run); pi.skills cannot be stored");
    return this.records.writePiRetainedFields(nodeId, { envPassthrough: fields.envPassthrough, modelOverrides: overrides, piLinkOperatorModels: fields.piLinkOperatorModels, piSkills });
  }

  /**
   * workspaces-qfjq.3: rewrite only a Pi seat's `env_passthrough` names (leaving `model_overrides` and `pi.link_operator_models`
   * untouched). Empty list clears to NULL. Re-validates every name through the BR-3 refusal list and max cap before writing.
   */
  setNodeEnvPassthrough(nodeId: NodeId, envPassthrough: readonly string[]): boolean {
    if (!this.records.canStore("envPassthrough")) throw new Error("nodes.env_passthrough is missing; env_passthrough cannot be stored");
    if (envPassthrough.length > PI_ENV_PASSTHROUGH_MAX) throw new Error(`env_passthrough: at most ${PI_ENV_PASSTHROUGH_MAX} names`);
    const seen = new Set<string>();
    for (const name of envPassthrough) {
      const refusal = piEnvPassthroughRefusal(name);
      if (refusal) throw new Error(`env_passthrough ${name} ${refusal}`);
      if (seen.has(name)) throw new Error(`env_passthrough ${name} is listed twice`);
      seen.add(name);
    }
    return this.records.writeEnvPassthrough(nodeId, [...envPassthrough]);
  }

  setNodeEffort(nodeId: NodeId, effort: string): boolean {
    return this.records.setNodeEffort(nodeId, effort);
  }

  /** Declare (true) or withdraw (false) the seat's Claude Code Remote Control. A relaunch from the spec
   *  writes the member's current declaration, so a spec change takes effect on the next launch. */
  setNodeRemoteControl(nodeId: NodeId, remoteControl: boolean): boolean {
    return this.records.setNodeRemoteControl(nodeId, remoteControl);
  }

  setNodeChrome(nodeId: NodeId, chrome: boolean): boolean {
    if (chrome && !this.records.canStore("chrome")) throw new Error("nodes.chrome is missing; the Chrome declaration cannot be stored");
    return this.records.setNodeChrome(nodeId, chrome);
  }

  /** Declare (true) or withdraw (false) the seat's ask-in-modal guard, like setNodeRemoteControl: a relaunch from the
   *  spec writes the member's current declaration, so a spec change takes effect on the next launch. */
  setNodeAskInModal(nodeId: NodeId, askInModal: boolean): boolean {
    return this.records.setNodeAskInModal(nodeId, askInModal);
  }

  /** Declare (true) or withdraw (false) the seat's Code Mode, like setNodeAskInModal (workspaces-o9o.123). */
  setNodeCodeMode(nodeId: NodeId, codeMode: boolean): boolean {
    return this.records.setNodeCodeMode(nodeId, codeMode);
  }

  /** A Claude Code seat's three retained launch declarations as every launch reads them (1 = declared; NULL or a missing column = not). */
  getNodeClaudeRetainedFields(nodeId: NodeId): { remoteControl: boolean; askInModal: boolean; codeMode: boolean; chrome: boolean } {
    return this.records.getNodeClaudeRetainedFields(nodeId);
  }

  /**
   * `rig seat apply-spec` on a Claude Code seat: rewrite remote_control, ask_in_modal and code_mode in one UPDATE, as the spec states
   * them (false clears to NULL, the value a node created without the field has). No silent skip, unlike the per-field setters above:
   * a missing column throws, so the caller's transaction rolls back rather than store some of the three.
   */
  setNodeClaudeRetainedFields(nodeId: NodeId, fields: ClaudeRetainedFields): boolean {
    for (const [declaration, column] of [["remoteControl", "remote_control"], ["askInModal", "ask_in_modal"], ["codeMode", "code_mode"]] as const) {
      if (!this.records.canStore(declaration)) throw new Error(`nodes.${column} is missing; the retained spec fields cannot be stored`);
    }
    if (fields.chrome && !this.records.canStore("chrome")) throw new Error("nodes.chrome is missing; the retained spec field cannot be stored");
    return this.records.writeClaudeRetainedFields(nodeId, fields);
  }

  /**
   * `rig seat apply-spec`: rewrite a seat's agent_ref and profile to what its spec member declares, in one UPDATE. Returns
   * false when no row matched, so the caller's transaction rolls back rather than report a write.
   */
  setNodeIdentityRefs(nodeId: NodeId, refs: { agentRef: string | null; profile: string | null }): boolean {
    return this.records.setNodeIdentityRefs(nodeId, refs);
  }

  /** Write (canonical path) or clear (null) the seat's own Claude config home. Returns false when the column
   *  isn't available or no row matched, so a caller never reports a change from it. */
  setNodeClaudeConfigDir(nodeId: NodeId, dir: string | null): boolean {
    return this.records.setNodeClaudeConfigDir(nodeId, dir);
  }

  /** The seat's own Claude config home, or null (the daemon's own selection). */
  getNodeClaudeConfigDir(nodeId: NodeId): string | null {
    return this.records.getNodeClaudeConfigDir(nodeId);
  }

  /** OPR.0.7.0.7: write or clear (null) a seat's explicit effort choice. Returns false when
   *  the column isn't available or no row matched, so a caller never reports a change from it. */
  setNodeEffortChoice(nodeId: NodeId, choice: string | null): boolean {
    return this.records.setNodeEffortChoice(nodeId, choice);
  }

  clearNodeEffort(nodeId: NodeId): boolean {
    return this.records.clearNodeEffort(nodeId);
  }

  addEdge(rigId: RigId, sourceId: NodeId, targetId: NodeId, kind: string): Edge {
    const id = ulid();
    return this.records.insertEdge(id, rigId, sourceId, targetId, kind);
  }

  getRig(rigId: RigId): RigWithRelations | null {
    return this.records.getRig(rigId);
  }

  listRigs(filter?: RigArchiveFilter, observe?: import("./request-phase-observer.js").QueryObservation): Rig[] {
    return this.records.listRigs(filter, observe);
  }

  /**
   * Returns the latest snapshot for this rig with at least one non-null resume token,
   * or null if no usable snapshot exists. Used by the lifecycle projection to derive
   * `recoverable` state.
   */
  findLatestUsableSnapshot(rigId: RigId): Snapshot | null {
    return usableSnapshotOrNull(this.records.latestSnapshotOf(rigId));
  }

  findRigsByName(name: string): Rig[] {
    return this.records.findRigsByName(name);
  }

  /** OF-135: the rig whose id is exactly `id`, archived or not, or null. Ids are unique, so a command that takes a rig id or
   *  a name tries this first (the precedence of the CLI's rig-handle.ts). */
  findRigById(id: RigId): { rig: Rig; archived: boolean } | null {
    return this.findRigByIdText(id);
  }

  /** A rig ref that is an id OR a name (`--rig <ref>`, a restore source): the text is looked up as an id and is never branded itself. The id of a hit
   *  is the stored row's (a RigId from the persistence boundary); a name finds nothing here and the caller goes on to look it up as a name. */
  findRigByIdText(ref: string): { rig: Rig; archived: boolean } | null {
    return this.records.findRigByIdText(ref);
  }

  /** #174: seat-ref resolution sees only unarchived rigs, as default reads do since migration 042. */
  findUnarchivedRigsByName(name: string): Rig[] {
    return this.records.findUnarchivedRigsByName(name);
  }

  getRigSummaries(filter?: RigArchiveFilter): Array<{ id: RigId; name: string; nodeCount: number; latestSnapshotAt: StoredTime | null; latestSnapshotId: string | null; hasServices: boolean; archivedAt: StoredTime | null }> {
    return this.records.getRigSummaries(filter);
  }

  /**
   * OPR.0.3.3.19 - soft-archive a rig: sets `archived_at`. The rigs row,
   * topology rows, and snapshots are all RETAINED (this is NOT the delete
   * path - contrast deleteRig). Returns false if the rig was already archived.
   */
  archiveRig(rigId: RigId): boolean {
    return this.records.archiveRig(rigId);
  }

  /** OPR.0.3.3.19 - reverse archive: clears `archived_at`. Returns false if not archived. */
  unarchiveRig(rigId: RigId): boolean {
    return this.records.unarchiveRig(rigId);
  }

  deleteRig(rigId: RigId): void {
    return this.records.deleteRig(rigId);
  }

  deleteNode(nodeId: NodeId): void {
    return this.records.deleteNode(nodeId);
  }

  setServicesRecord(rigId: RigId, record: RigServicesRecordInput): RigServicesRecord {
    const composeFile = resolve(record.rigRoot, record.composeFile);
    if (!this.records.rigExists(rigId)) throw new Error(`Rig not found: ${rigId}`);
    // Keep the fallback aligned with bootstrap's unique, stable rig-ID default.
    const projectName = record.projectName ?? this.getServicesRecord(rigId)?.projectName ?? deriveComposeProjectName(rigId);
    const stored = this.records.upsertServicesRecord(rigId, {
      kind: record.kind,
      specJson: record.specJson,
      rigRoot: record.rigRoot,
      composeFile,
      projectName,
      latestReceiptJson: record.latestReceiptJson ?? null,
    });
    if (!stored) throw new Error(`Failed to persist services record for rig ${rigId}`);
    return stored;
  }

  /** The facts a services teardown decides on; the decision is decideServicesProjectTeardown (services-project-successor.ts). */
  readServicesProjectUsers(rigId: RigId, projectName: string): ServicesProjectUsers {
    return this.records.readServicesProjectUsers(rigId, projectName);
  }

  getServicesRecord(rigId: RigId): RigServicesRecord | null {
    return this.records.getServicesRecord(rigId);
  }

  updateServicesReceipt(rigId: RigId, latestReceiptJson: string | null): RigServicesRecord | null {
    return this.records.updateServicesReceipt(rigId, latestReceiptJson);
  }
}

export interface RigServicesRecordInput {
  kind: "compose";
  specJson: string;
  rigRoot: string;
  composeFile: string;
  projectName?: string;
  latestReceiptJson?: string | null;
}
