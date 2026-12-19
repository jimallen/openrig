import { dbRigLookup } from "./sqlite-rig-ref-lookup.js";
import { storedInstantMs, storedTimeOf, timeTextOf, type StoredTime } from "../domain/time-values.js";
import type Database from "better-sqlite3";
import { archiveWhereClause, readSavedPackageRefs, readSavedSessionSource, usableSnapshotOrNull, type NodeOptions, type RigArchiveFilter } from "../domain/rig-repository.js";
import type { ResolvedSeatSpec, RigRepositoryRecords, ServicesRecordWrite, StorableSeatDeclaration, StoredFlag, StoredJson } from "../domain/rig-repository-records.js";
import type { AgentsManagedBlockDestination, ClaudeManagedBlockFile } from "../domain/managed-blocks.js";
import type { RigServicesRecord } from "../domain/rig-services-types.js";
import type { ServicesGeneration, ServicesProjectUsers } from "../domain/services-project-successor.js";
import type { Rig, Node, Edge, Binding, NodeWithBinding, RigWithRelations } from "../domain/types.js";
import type { Snapshot, UsableOccupantSnapshot } from "../domain/snapshot-repository.js";
import { readStoredJson } from "../domain/stored-json.js";
import type { LogicalId } from "../domain/logical-id.js";
import type { RigId } from "../domain/rig-id.js";
import type { NodeId } from "../domain/node-id.js";
import type { SessionName } from "../domain/session-name.js";
import type { ClaudeRetainedFields } from "../domain/seat/seat-writer.js";
import type { TaskRef } from "../domain/seat-tasks/seat-tasks.js";
import type { PiModelOverrides } from "../domain/runner-vocabulary.js";
import type { PiSkillOverride } from "../domain/provider/pi/pi-skills.js";
import type { SessionSourceSpec } from "../domain/session-source-types.js";
import type { RigRefLookup } from "../domain/rig-ref.js";
import { safeSqliteInteger } from "./sqlite-safe-integer.js";

interface SnapshotRow { id: string; rig_id: RigId; kind: string; status: string; data: string; created_at: string }

/** A stored snapshot row with its data parsed, or null when the data is not JSON (it can never be usable). */
function snapshotFromRow(row: SnapshotRow): Snapshot | null {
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

/** The latest usable snapshot of a rig, read on a connection the caller holds (the seat inventory's facts adapter). */
export function findLatestUsableSnapshot(db: Database.Database, rigId: RigId): UsableOccupantSnapshot | null {
  return usableSnapshotOrNull(new SqliteRigRepositoryRecords(db).latestSnapshotOf(rigId));
}

/** The all-rigs batched form of `findLatestUsableSnapshot`, on a connection the caller holds. */
export function findLatestUsableSnapshotsForAllRigs(db: Database.Database): Map<string, UsableOccupantSnapshot> {
  const out: Map<string, UsableOccupantSnapshot> = new Map();
  for (const snap of new SqliteRigRepositoryRecords(db).latestSnapshotOfEachRig()) {
    const usable = usableSnapshotOrNull(snap);
    if (usable) out.set(usable.rigId, usable);
  }
  return out;
}

/** The rig repository's records on SQLite (workspaces-yn3o.2): every statement RigRepository ran on its own connection, moved
 *  here with its text unchanged. The repository keeps its policy (id mints, the same-rig guard, validation, the usable-snapshot
 *  rule, the creation hook) and asks this adapter for rows. */
/** The nodes column that holds each storable seat declaration: the translation behind RigRepositoryRecords.canStore. */
const NODE_COLUMN_OF: Readonly<Record<StorableSeatDeclaration, string>> = {
  askInModal: "ask_in_modal", codeMode: "code_mode", chrome: "chrome", taskRef: "task_ref", claudeConfigDir: "claude_config_dir",
  envPassthrough: "env_passthrough", modelOverrides: "model_overrides", linkOperatorModels: "pi_link_operator_models", piSkills: "pi_skills", remoteControl: "remote_control",
};

/** A JSON text column as the port reports it: nothing stored (NULL or empty), text that is not JSON, or the decoded value. */
function decodeStoredJson(text: string | null): StoredJson {
  if (!text) return { kind: "absent" };
  try { return { kind: "decoded", value: JSON.parse(text) as unknown }; } catch { return { kind: "undecodable" }; }
}

export class SqliteRigRepositoryRecords implements RigRepositoryRecords {
  private readonly db: Database.Database;
  setNodeRestorePolicy(node: NodeId, policy: string): void {
    this.db.prepare("UPDATE nodes SET restore_policy = ? WHERE id = ?").run(policy, node);
  }

  setNodeResolvedSpec(node: NodeId, spec: ResolvedSeatSpec): void {
    this.db.prepare(
      `UPDATE nodes
         SET restore_policy = ?,
             resolved_spec_name = ?,
             resolved_spec_version = ?,
             resolved_spec_hash = ?
         WHERE id = ?`,
    ).run(spec.restorePolicy, spec.resolvedSpecName, spec.resolvedSpecVersion, spec.resolvedSpecHash, node);
  }
  readonly rigRefs: RigRefLookup;
  constructor(db: Database.Database) {
    this.db = db;
    this.rigRefs = dbRigLookup(db);
  }

  sharesConnectionWith(handle: unknown): boolean {
    return handle === this.db;
  }

  isConnectionSharedBy(collaborator: { sharesConnectionWith(handle: unknown): boolean }): boolean {
    return collaborator.sharesConnectionWith(this.db);
  }

  insertRig(id: RigId, name: string, installRoot?: string): Rig {
    if (installRoot !== undefined) {
      this.db.prepare("INSERT INTO rigs (id, name, install_root) VALUES (?, ?, ?)")
        .run(id, name, installRoot);
    } else {
      this.db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(id, name);
    }

    return this.rowToRig(
      this.db.prepare("SELECT * FROM rigs WHERE id = ?").get(id) as RigRow
    );
  }

  podRigOf(podId: string): RigId | null {
    const pod = this.db.prepare("SELECT rig_id FROM pods WHERE id = ?").get(podId) as { rig_id: RigId } | undefined;
    return pod ? pod.rig_id : null;
  }

  addNodeAtomically<T>(write: () => T): T {
    return this.db.transaction(write)();
  }

  insertNode(id: NodeId, rigId: RigId, logicalId: LogicalId, opts?: NodeOptions): void {
    if (this.hasNodeColumn("codex_config_profile") && this.hasNodeColumn("permission_policy")) {
      // OPR.0.4.8.3 Seam B: both ALTER-added optional columns present (migrations 022 + 055; 055
      // runs after 022, so a permission_policy column implies a codex_config_profile column).
      this.db
        .prepare(
          `INSERT INTO nodes (id, rig_id, logical_id, role, runtime, model, codex_config_profile, permission_policy, cwd, surface_hint, workspace, restore_policy, package_refs,
           pod_id, agent_ref, profile, label, resolved_spec_name, resolved_spec_version, resolved_spec_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          rigId,
          logicalId,
          opts?.role ?? null,
          opts?.runtime ?? null,
          opts?.model ?? null,
          opts?.codexConfigProfile ?? null,
          opts?.permissionPolicy ?? null,
          opts?.cwd ?? null,
          opts?.surfaceHint ?? null,
          opts?.workspace ?? null,
          opts?.restorePolicy ?? null,
          opts?.packageRefs ? JSON.stringify(opts.packageRefs) : null,
          opts?.podId ?? null,
          opts?.agentRef ?? null,
          opts?.profile ?? null,
          opts?.label ?? null,
          opts?.resolvedSpecName ?? null,
          opts?.resolvedSpecVersion ?? null,
          opts?.resolvedSpecHash ?? null,
        );
    } else if (this.hasNodeColumn("codex_config_profile")) {
      this.db
        .prepare(
          `INSERT INTO nodes (id, rig_id, logical_id, role, runtime, model, codex_config_profile, cwd, surface_hint, workspace, restore_policy, package_refs,
           pod_id, agent_ref, profile, label, resolved_spec_name, resolved_spec_version, resolved_spec_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          rigId,
          logicalId,
          opts?.role ?? null,
          opts?.runtime ?? null,
          opts?.model ?? null,
          opts?.codexConfigProfile ?? null,
          opts?.cwd ?? null,
          opts?.surfaceHint ?? null,
          opts?.workspace ?? null,
          opts?.restorePolicy ?? null,
          opts?.packageRefs ? JSON.stringify(opts.packageRefs) : null,
          opts?.podId ?? null,
          opts?.agentRef ?? null,
          opts?.profile ?? null,
          opts?.label ?? null,
          opts?.resolvedSpecName ?? null,
          opts?.resolvedSpecVersion ?? null,
          opts?.resolvedSpecHash ?? null,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO nodes (id, rig_id, logical_id, role, runtime, model, cwd, surface_hint, workspace, restore_policy, package_refs,
           pod_id, agent_ref, profile, label, resolved_spec_name, resolved_spec_version, resolved_spec_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          rigId,
          logicalId,
          opts?.role ?? null,
          opts?.runtime ?? null,
          opts?.model ?? null,
          opts?.cwd ?? null,
          opts?.surfaceHint ?? null,
          opts?.workspace ?? null,
          opts?.restorePolicy ?? null,
          opts?.packageRefs ? JSON.stringify(opts.packageRefs) : null,
          opts?.podId ?? null,
          opts?.agentRef ?? null,
          opts?.profile ?? null,
          opts?.label ?? null,
          opts?.resolvedSpecName ?? null,
          opts?.resolvedSpecVersion ?? null,
          opts?.resolvedSpecHash ?? null,
        );
    }
  }

  storeSessionSource(id: NodeId, sessionSource: SessionSourceSpec): void {
    if (this.hasNodeColumn("session_source_json")) {
      this.db.prepare("UPDATE nodes SET session_source_json = ? WHERE id = ?")
        .run(JSON.stringify(sessionSource), id);
    }
  }

  storeEffort(id: NodeId, effort: string): void {
    if (this.hasNodeColumn("effort")) {
      this.db.prepare("UPDATE nodes SET effort = ? WHERE id = ?")
        .run(effort, id);
    }
  }

  storeRemoteControl(id: NodeId): void {
    if (this.hasNodeColumn("remote_control")) {
      this.db.prepare("UPDATE nodes SET remote_control = 1 WHERE id = ?").run(id);
    }
  }

  storeChrome(id: NodeId): void {
    this.db.prepare("UPDATE nodes SET chrome = 1 WHERE id = ?").run(id);
  }

  storeAskInModal(id: NodeId): void {
    this.db.prepare("UPDATE nodes SET ask_in_modal = 1 WHERE id = ?").run(id);
  }

  storeCodeMode(id: NodeId, codeMode = true): void {
    this.db.prepare("UPDATE nodes SET code_mode = ? WHERE id = ?").run(codeMode ? 1 : 0, id);
  }

  storeTaskRef(id: NodeId, taskRef: TaskRef): void {
    this.db.prepare("UPDATE nodes SET task_ref = ? WHERE id = ?").run(taskRef, id);
  }

  storeClaudeConfigDir(id: NodeId, claudeConfigDir: string): void {
    this.db.prepare("UPDATE nodes SET claude_config_dir = ? WHERE id = ?").run(claudeConfigDir, id);
  }

  storeEnvPassthrough(id: NodeId, envPassthrough: string[]): void {
    this.db.prepare("UPDATE nodes SET env_passthrough = ? WHERE id = ?").run(JSON.stringify(envPassthrough), id);
  }

  storeModelOverrides(id: NodeId, normalized: PiModelOverrides): void {
    this.db.prepare("UPDATE nodes SET model_overrides = ? WHERE id = ?").run(JSON.stringify(normalized), id);
  }

  storeLinkOperatorModels(id: NodeId): void {
    this.db.prepare("UPDATE nodes SET pi_link_operator_models = 1 WHERE id = ?").run(id);
  }

  storePiSkills(id: NodeId, skills: readonly PiSkillOverride[]): void {
    this.db.prepare("UPDATE nodes SET pi_skills = ? WHERE id = ?").run(JSON.stringify(skills), id);
  }

  nodeById(id: NodeId): Node {
    return this.rowToNode(
      this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(id) as NodeRow
    );
  }

  storedModelOverrides(nodeId: NodeId): StoredJson {
    const row = this.db.prepare("SELECT model_overrides AS v FROM nodes WHERE id = ?").get(nodeId) as { v: string | null } | undefined;
    return decodeStoredJson(row?.v ?? null);
  }

  storedLinkOperatorModels(nodeId: NodeId): StoredFlag {
    const row = this.db.prepare("SELECT pi_link_operator_models AS v FROM nodes WHERE id = ?").get(nodeId) as { v: number | null } | undefined;
    const stored = row?.v ?? null;
    if (stored === null) return "absent";
    return stored === 1 ? "declared" : "damaged";
  }

  storedPiSkills(nodeId: NodeId): StoredJson {
    const row = this.db.prepare<[NodeId], { v: string | null }>("SELECT pi_skills AS v FROM nodes WHERE id = ?").get(nodeId);
    return decodeStoredJson(row?.v ?? null);
  }

  storedEnvPassthrough(nodeId: NodeId): StoredJson {
    const row = this.db.prepare("SELECT env_passthrough AS v FROM nodes WHERE id = ?").get(nodeId) as { v: string | null } | undefined;
    return decodeStoredJson(row?.v ?? null);
  }

  writePiRetainedFields(nodeId: NodeId, fields: { envPassthrough: string[]; modelOverrides: PiModelOverrides | null; piLinkOperatorModels: boolean; piSkills?: readonly PiSkillOverride[] | null }): boolean {
    if (this.canStore("piSkills")) {
      const result = this.db.prepare("UPDATE nodes SET env_passthrough = ?, model_overrides = ?, pi_link_operator_models = ?, pi_skills = ? WHERE id = ?")
        .run(fields.envPassthrough.length > 0 ? JSON.stringify(fields.envPassthrough) : null, fields.modelOverrides ? JSON.stringify(fields.modelOverrides) : null,
          fields.piLinkOperatorModels ? 1 : null, fields.piSkills && fields.piSkills.length > 0 ? JSON.stringify(fields.piSkills) : null, nodeId);
      return result.changes > 0;
    }
    const result = this.db.prepare("UPDATE nodes SET env_passthrough = ?, model_overrides = ?, pi_link_operator_models = ? WHERE id = ?")
      .run(fields.envPassthrough.length > 0 ? JSON.stringify(fields.envPassthrough) : null, fields.modelOverrides ? JSON.stringify(fields.modelOverrides) : null,
        fields.piLinkOperatorModels ? 1 : null, nodeId);
    return result.changes > 0;
  }

  writeEnvPassthrough(nodeId: NodeId, envPassthrough: string[]): boolean {
    const result = this.db.prepare("UPDATE nodes SET env_passthrough = ? WHERE id = ?")
      .run(envPassthrough.length > 0 ? JSON.stringify(envPassthrough) : null, nodeId);
    return result.changes > 0;
  }

  writeClaudeRetainedFields(nodeId: NodeId, fields: ClaudeRetainedFields): boolean {
    const rawCodeMode = fields.codeMode === true ? 1 : fields.codeMode === false ? 0 : null;
    if (this.hasNodeColumn("chrome")) {
      return this.db.prepare("UPDATE nodes SET remote_control = ?, ask_in_modal = ?, code_mode = ?, chrome = ? WHERE id = ?")
        .run(fields.remoteControl ? 1 : null, fields.askInModal ? 1 : null, rawCodeMode, fields.chrome ? 1 : null, nodeId).changes > 0;
    }
    if (fields.chrome) throw new Error("Cannot store Chrome opt-in: nodes.chrome migration is missing");
    return this.db.prepare("UPDATE nodes SET remote_control = ?, ask_in_modal = ?, code_mode = ? WHERE id = ?")
      .run(fields.remoteControl ? 1 : null, fields.askInModal ? 1 : null, rawCodeMode, nodeId).changes > 0;
  }

  insertEdge(id: string, rigId: RigId, sourceId: NodeId, targetId: NodeId, kind: string): Edge {
    this.db
      .prepare(
        "INSERT INTO edges (id, rig_id, source_id, target_id, kind) VALUES (?, ?, ?, ?, ?)"
      )
      .run(id, rigId, sourceId, targetId, kind);

    return this.rowToEdge(
      this.db.prepare("SELECT * FROM edges WHERE id = ?").get(id) as EdgeRow
    );
  }

  latestSnapshotOf(rigId: RigId): Snapshot | null {
    const row = this.db.prepare(
    "SELECT * FROM snapshots WHERE rig_id = ? ORDER BY created_at DESC, id DESC LIMIT 1"
  ).get(rigId) as SnapshotRow | undefined;
    if (!row) return null;
    return snapshotFromRow(row);
  }

  latestSnapshotOfEachRig(): Snapshot[] {
    const rows = this.db.prepare(`
    SELECT s.* FROM snapshots s
    WHERE s.id = (
      SELECT s2.id FROM snapshots s2 WHERE s2.rig_id = s.rig_id
      ORDER BY s2.created_at DESC, s2.id DESC LIMIT 1
    )
  `).all() as SnapshotRow[];
    const out: Snapshot[] = [];
    for (const row of rows) {
      const snap = snapshotFromRow(row);
      if (snap) out.push(snap);
    }
    return out;
  }

  rigExists(rigId: RigId): boolean {
    const rig = this.db.prepare("SELECT 1 AS present FROM rigs WHERE id = ?").get(rigId);
    return Boolean(rig);
  }

  upsertServicesRecord(rigId: RigId, record: ServicesRecordWrite): RigServicesRecord | null {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO rig_services (
        rig_id,
        kind,
        spec_json,
        rig_root,
        compose_file,
        project_name,
        latest_receipt_json,
        created_at,
        updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(rig_id) DO UPDATE SET
        kind = excluded.kind,
        spec_json = excluded.spec_json,
        rig_root = excluded.rig_root,
        compose_file = excluded.compose_file,
        project_name = excluded.project_name,
        latest_receipt_json = excluded.latest_receipt_json,
        updated_at = excluded.updated_at
    `).run(
      rigId,
      record.kind,
      record.specJson,
      record.rigRoot,
      record.composeFile,
      record.projectName,
      record.latestReceiptJson ?? null,
      now,
      now,
    );
    const stored = this.db.prepare("SELECT * FROM rig_services WHERE rig_id = ?").get(rigId) as RigServicesRow | undefined;
    return stored ? this.rowToServicesRecord(stored) : null;
  }

  /** Canonical bundle materialization folder, independent of seats' working directories. */
  getRigInstallRoot(rigId: RigId): string | null {
    const row = this.db.prepare("SELECT * FROM rigs WHERE id = ?").get(rigId) as
      { install_root?: string | null } | undefined;
    return row?.install_root ?? null;
  }

  /** OF-32: record where this rig's spec came from, as the operator named it (a library link keeps its
   *  link spelling). Resolved again at each use; never a substitute for the startup context itself. */
  setRigSpecSource(rigId: RigId, specSourcePath: string): void {
    this.db.prepare("UPDATE rigs SET spec_source_path = ? WHERE id = ?").run(specSourcePath, rigId);
  }

  /** OF-32: the recorded spec source, or null when none was recorded (older rigs, specs without a file). */
  getRigSpecSource(rigId: RigId): string | null {
    const row = this.db.prepare("SELECT spec_source_path FROM rigs WHERE id = ?").get(rigId) as
      { spec_source_path: string | null } | undefined;
    return row?.spec_source_path ?? null;
  }

  /**
   * PL-007 Workspace Primitive — persist the typed workspace block on the
   * rigs row. Stored as JSON in `workspace_json` (migration 038). Pass
   * null to clear. Older test fixtures that bypass the canonical migration
   * list don't have the column; setter is a no-op in that case (the
   * caller's contract is "best-effort persistence"). Whoami / node-inventory
   * read this column to surface the rig's workspace block alongside cwd.
   */
  setRigWorkspace(rigId: RigId, workspace: import("../domain/workspace/workspace-spec-types.js").WorkspaceSpec | null): void {
    if (!this.hasRigColumn("workspace_json")) return;
    const json = workspace ? JSON.stringify(workspace) : null;
    this.db.prepare("UPDATE rigs SET workspace_json = ?, updated_at = ? WHERE id = ?")
      .run(json, new Date().toISOString(), rigId);
  }

  /** PL-007 — read the persisted workspace block for a rig. */
  getRigWorkspace(rigId: RigId): import("../domain/workspace/workspace-spec-types.js").WorkspaceSpec | null {
    if (!this.hasRigColumn("workspace_json")) return null;
    const row = this.db.prepare("SELECT workspace_json FROM rigs WHERE id = ?")
      .get(rigId) as { workspace_json: string | null } | undefined;
    if (!row?.workspace_json) return null;
    try {
      return JSON.parse(row.workspace_json) as import("../domain/workspace/workspace-spec-types.js").WorkspaceSpec;
    } catch {
      return null;
    }
  }

  /** OF-278: the rig's `question_policy.auto_answer_after`, in minutes (0 = off). null clears it back to the default wait. */
  setRigQuestionAutoAnswerMinutes(rigId: RigId, minutes: number | null): void {
    const safeMinutes = minutes === null ? null : safeSqliteInteger(minutes, "rigs.question_auto_answer_minutes");
    if (!this.hasRigColumn("question_auto_answer_minutes")) return;
    this.db.prepare("UPDATE rigs SET question_auto_answer_minutes = ?, updated_at = ? WHERE id = ?").run(safeMinutes, new Date().toISOString(), rigId);
  }

  /** The stored wait in minutes, or null for the default. */
  getRigQuestionAutoAnswerMinutes(rigId: RigId): number | null {
    if (!this.hasRigColumn("question_auto_answer_minutes")) return null;
    const row = this.db.prepare("SELECT question_auto_answer_minutes AS m FROM rigs WHERE id = ?").get(rigId) as { m: unknown } | undefined;
    if (row?.m == null) return null;
    return safeSqliteInteger(row.m, "rigs.question_auto_answer_minutes");
  }

  setRigNonInterruptive(rigId: RigId, enabled: boolean): void {
    if (!this.hasRigColumn("non_interruptive")) return;
    this.db.prepare("UPDATE rigs SET non_interruptive = ?, updated_at = ? WHERE id = ?")
      .run(enabled ? 1 : 0, new Date().toISOString(), rigId);
  }

  /** workspaces-mo3k: the continuity of the node's CURRENT occupant, as its launch computed it. A fork launch records 'forked' when
   *  it begins; any other harness launch clears it then (null: no stale stamp survives a launch that fails) and records the outcome
   *  when it succeeds, so 'forked' means the current occupant was forked (sl1's fork-only rule reads it). The handover and
   *  lifecycle services record their own outcomes. */
  recordNodeContinuityOutcome(nodeId: NodeId, outcome: "resumed" | "fresh" | "forked" | "rebuilt" | null): void {
    this.db.prepare("UPDATE nodes SET continuity_outcome = ? WHERE id = ?").run(outcome, nodeId);
  }

  getRigNonInterruptive(rigId: RigId): boolean {
    if (!this.hasRigColumn("non_interruptive")) return false;
    const row = this.db.prepare("SELECT non_interruptive FROM rigs WHERE id = ?")
      .get(rigId) as { non_interruptive: number } | undefined;
    return row?.non_interruptive === 1;
  }

  /** OPR.0.4.8.3 Seam B — persist a rig's attached permission_policy REF (builtin:<name> or a
   *  spec-relative custom path), or null to clear. Mirrors setRigWorkspace (migration 056). */
  setRigPermissionPolicy(rigId: RigId, permissionPolicy: string | null): void {
    if (!this.hasRigColumn("permission_policy")) return;
    this.db.prepare("UPDATE rigs SET permission_policy = ?, updated_at = ? WHERE id = ?")
      .run(permissionPolicy ?? null, new Date().toISOString(), rigId);
  }

  /** OPR.0.4.8.3 Seam B — read the persisted rig-level permission_policy REF (null when none). */
  getRigPermissionPolicy(rigId: RigId): string | null {
    if (!this.hasRigColumn("permission_policy")) return null;
    const row = this.db.prepare("SELECT permission_policy FROM rigs WHERE id = ?")
      .get(rigId) as { permission_policy: string | null } | undefined;
    return row?.permission_policy ?? null;
  }

  /** #25 — persist the rig's selected Claude managed-block file (migration 085), or null for
   *  the CLAUDE.md default. Mirrors setRigPermissionPolicy. */
  setRigClaudeManagedBlockFile(rigId: RigId, file: ClaudeManagedBlockFile | null): void {
    if (!this.hasRigColumn("claude_managed_block_file")) return;
    this.db.prepare("UPDATE rigs SET claude_managed_block_file = ?, updated_at = ? WHERE id = ?")
      .run(file ?? null, new Date().toISOString(), rigId);
  }

  /** #25 — the rig's selected Claude managed-block file, or null when it uses the default. */
  getRigClaudeManagedBlockFile(rigId: RigId): ClaudeManagedBlockFile | null {
    if (!this.hasRigColumn("claude_managed_block_file")) return null;
    const row = this.db.prepare("SELECT claude_managed_block_file FROM rigs WHERE id = ?")
      .get(rigId) as { claude_managed_block_file: ClaudeManagedBlockFile | null } | undefined;
    return row?.claude_managed_block_file ?? null;
  }

  /** #64 — persist the rig's selected Codex or Pi managed-block destination (migration 144), or null for default. */
  setRigManagedBlockDestination(rigId: RigId, runtime: "codex" | "pi", destination: AgentsManagedBlockDestination | null): void {
    const column = runtime === "codex" ? "codex_managed_block_destination" : "pi_managed_block_destination";
    if (!this.hasRigColumn(column)) return;
    this.db.prepare(`UPDATE rigs SET ${column} = ?, updated_at = ? WHERE id = ?`)
      .run(destination ?? null, new Date().toISOString(), rigId);
  }

  /** #64 — read the rig's selected Codex or Pi managed-block destination, or null for default. */
  getRigManagedBlockDestination(rigId: RigId, runtime: "codex" | "pi"): AgentsManagedBlockDestination | null {
    const column = runtime === "codex" ? "codex_managed_block_destination" : "pi_managed_block_destination";
    if (!this.hasRigColumn(column)) return null;
    const row = this.db.prepare(`SELECT ${column} as dest FROM rigs WHERE id = ?`)
      .get(rigId) as { dest: AgentsManagedBlockDestination | null } | undefined;
    return row?.dest ?? null;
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
    if (!this.hasRigColumn("rig_policy_launch_posture")) return;
    this.db.prepare(
      "UPDATE rigs SET rig_policy_origin = ?, rig_policy_resolved_target = ?, rig_policy_declaring_dir = ?, rig_policy_launch_posture = ?, updated_at = ? WHERE id = ?",
    ).run(provenance.origin, provenance.resolvedTarget, provenance.declaringDir, provenance.launchPosture, new Date().toISOString(), rigId);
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
    if (!this.hasRigColumn("rig_policy_launch_posture")) return null;
    const row = this.db.prepare(
      "SELECT permission_policy, rig_policy_origin, rig_policy_resolved_target, rig_policy_declaring_dir, rig_policy_launch_posture FROM rigs WHERE id = ?",
    ).get(rigId) as {
      permission_policy: string | null;
      rig_policy_origin: string | null;
      rig_policy_resolved_target: string | null;
      rig_policy_declaring_dir: string | null;
      rig_policy_launch_posture: string | null;
    } | undefined;
    if (row?.rig_policy_origin == null || row.rig_policy_launch_posture == null) return null;
    return {
      origin: row.rig_policy_origin as "builtin" | "custom" | "deliberate_none",
      resolvedTarget: row.rig_policy_resolved_target,
      declaringDir: row.rig_policy_declaring_dir,
      launchPosture: row.rig_policy_launch_posture as "floor" | "full_bypass" | "auto",
      rigRef: row.permission_policy,
    };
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
    if (!this.hasNodeColumn("policy_launch_posture")) return;
    this.db.prepare(
      "UPDATE nodes SET policy_origin = ?, policy_resolved_target = ?, policy_declaring_dir = ?, policy_launch_posture = ? WHERE id = ?",
    ).run(provenance.origin, provenance.resolvedTarget, provenance.declaringDir, provenance.launchPosture, nodeId);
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
    if (!this.hasNodeColumn("policy_launch_posture")) return null;
    const row = this.db.prepare(
      "SELECT permission_policy, policy_origin, policy_resolved_target, policy_declaring_dir, policy_launch_posture FROM nodes WHERE id = ?",
    ).get(nodeId) as {
      permission_policy: string | null;
      policy_origin: string | null;
      policy_resolved_target: string | null;
      policy_declaring_dir: string | null;
      policy_launch_posture: string | null;
    } | undefined;
    if (row?.policy_origin == null || row.policy_launch_posture == null) return null;
    return {
      origin: row.policy_origin as "builtin" | "custom" | "deliberate_none",
      resolvedTarget: row.policy_resolved_target,
      declaringDir: row.policy_declaring_dir,
      launchPosture: row.policy_launch_posture as "floor" | "full_bypass" | "auto",
      nodeRef: row.permission_policy,
    };
  }

  /** S5 (OPR.0.5.4.7) — the first supported nodes.model write (the inventory was insert-only;
   *  KI-5.3-9). Every managed resume/successor launch reads node.model at call time, so this
   *  UPDATE is the complete persistence half of set-model. Returns whether a row changed. */
  setNodeModel(nodeId: NodeId, model: string): boolean {
    const result = this.db
      .prepare("UPDATE nodes SET model = ? WHERE id = ?")
      .run(model, nodeId);
    return result.changes > 0;
  }

  setNodeEffort(nodeId: NodeId, effort: string): boolean {
    if (!this.hasNodeColumn("effort")) return false;
    const result = this.db
      .prepare("UPDATE nodes SET effort = ? WHERE id = ?")
      .run(effort, nodeId);
    return result.changes > 0;
  }

  /** Declare (true) or withdraw (false) the seat's Claude Code Remote Control. A relaunch from the spec
   *  writes the member's current declaration, so a spec change takes effect on the next launch. */
  setNodeRemoteControl(nodeId: NodeId, remoteControl: boolean): boolean {
    if (!this.hasNodeColumn("remote_control")) return false;
    const result = this.db
      .prepare("UPDATE nodes SET remote_control = ? WHERE id = ?")
      .run(remoteControl ? 1 : null, nodeId);
    return result.changes > 0;
  }

  setNodeChrome(nodeId: NodeId, chrome: boolean): boolean {
    if (!this.hasNodeColumn("chrome")) return false;
    return this.db.prepare("UPDATE nodes SET chrome = ? WHERE id = ?").run(chrome ? 1 : null, nodeId).changes > 0;
  }

  /** Declare (true) or withdraw (false) the seat's ask-in-modal guard, like setNodeRemoteControl: a relaunch from the
   *  spec writes the member's current declaration, so a spec change takes effect on the next launch. */
  setNodeAskInModal(nodeId: NodeId, askInModal: boolean): boolean {
    if (!this.hasNodeColumn("ask_in_modal")) return false;
    return this.db.prepare("UPDATE nodes SET ask_in_modal = ? WHERE id = ?").run(askInModal ? 1 : null, nodeId).changes > 0;
  }

  /** Persist a seat's Code Mode declaration: `true` -> 1, `false` -> 0 (explicit opt-out), `null` -> NULL (undeclared / default-on). */
  setNodeCodeMode(nodeId: NodeId, codeMode: boolean | null): boolean {
    if (!this.hasNodeColumn("code_mode")) return false;
    const raw = codeMode === true ? 1 : codeMode === false ? 0 : null;
    return this.db.prepare("UPDATE nodes SET code_mode = ? WHERE id = ?").run(raw, nodeId).changes > 0;
  }

  /** Read a seat's tri-state `nodes.code_mode` declaration (`true` for 1, `false` for 0, `null` for NULL/missing column). */
  getNodeCodeModeDeclaration(nodeId: NodeId): boolean | null {
    if (!this.hasNodeColumn("code_mode")) return null;
    const row = this.db.prepare<[NodeId], { v: number | null }>("SELECT code_mode AS v FROM nodes WHERE id = ?").get(nodeId);
    if (row?.v === 1) return true;
    if (row?.v === 0) return false;
    return null;
  }

  /** A Claude Code seat's three retained launch declarations as every launch reads them (1 = declared; NULL or a missing column = not). */
  getNodeClaudeRetainedFields(nodeId: NodeId): { remoteControl: boolean; askInModal: boolean; codeMode: boolean; chrome: boolean } {
    const read = (column: "remote_control" | "ask_in_modal" | "code_mode" | "chrome") => this.hasNodeColumn(column)
      && (this.db.prepare(`SELECT ${column} AS v FROM nodes WHERE id = ?`).get(nodeId) as { v: number | null } | undefined)?.v === 1;
    return { remoteControl: read("remote_control"), askInModal: read("ask_in_modal"), codeMode: read("code_mode"), chrome: read("chrome") };
  }

  /**
   * `rig seat apply-spec`: rewrite a seat's agent_ref and profile to what its spec member declares, in one UPDATE. Returns
   * false when no row matched, so the caller's transaction rolls back rather than report a write.
   */
  setNodeIdentityRefs(nodeId: NodeId, refs: { agentRef: string | null; profile: string | null }): boolean {
    return this.db.prepare("UPDATE nodes SET agent_ref = ?, profile = ? WHERE id = ?").run(refs.agentRef, refs.profile, nodeId).changes > 0;
  }

  /** Write (canonical path) or clear (null) the seat's own Claude config home. Returns false when the column
   *  isn't available or no row matched, so a caller never reports a change from it. */
  setNodeClaudeConfigDir(nodeId: NodeId, dir: string | null): boolean {
    if (!this.hasNodeColumn("claude_config_dir")) return false;
    return this.db.prepare("UPDATE nodes SET claude_config_dir = ? WHERE id = ?").run(dir, nodeId).changes > 0;
  }

  /** The seat's own Claude config home, or null (the daemon's own selection). */
  getNodeClaudeConfigDir(nodeId: NodeId): string | null {
    if (!this.hasNodeColumn("claude_config_dir")) return null;
    const row = this.db.prepare("SELECT claude_config_dir AS dir FROM nodes WHERE id = ?").get(nodeId) as { dir: string | null } | undefined;
    return row?.dir ?? null;
  }

  /** OPR.0.7.0.7: write or clear (null) a seat's explicit effort choice. Returns false when
   *  the column isn't available or no row matched, so a caller never reports a change from it. */
  setNodeEffortChoice(nodeId: NodeId, choice: string | null): boolean {
    if (!this.hasNodeColumn("effort_choice")) return false;
    return this.db.prepare("UPDATE nodes SET effort_choice = ? WHERE id = ?")
      .run(choice, nodeId).changes > 0;
  }

  clearNodeEffort(nodeId: NodeId): boolean {
    if (!this.hasNodeColumn("effort")) return false;
    const result = this.db
      .prepare("UPDATE nodes SET effort = NULL WHERE id = ?")
      .run(nodeId);
    return result.changes > 0;
  }

  getRig(rigId: RigId): RigWithRelations | null {
    const rigRow = this.db
      .prepare("SELECT * FROM rigs WHERE id = ?")
      .get(rigId) as RigRow | undefined;

    if (!rigRow) return null;

    const nodeRows = this.db
      .prepare("SELECT * FROM nodes WHERE rig_id = ? ORDER BY created_at")
      .all(rigId) as NodeRow[];

    const edgeRows = this.db
      .prepare("SELECT * FROM edges WHERE rig_id = ?")
      .all(rigId) as EdgeRow[];

    const nodes: NodeWithBinding[] = nodeRows.map((row) => {
      const bindingRow = this.db
        .prepare("SELECT * FROM bindings WHERE node_id = ?")
        .get(row.id) as BindingRow | undefined;

      return {
        ...this.rowToNode(row),
        binding: bindingRow ? this.rowToBinding(bindingRow) : null,
      };
    });

    return {
      rig: this.rowToRig(rigRow),
      nodes,
      edges: edgeRows.map((r) => this.rowToEdge(r)),
    };
  }

  listRigs(filter?: RigArchiveFilter, observe?: import("../domain/request-phase-observer.js").QueryObservation): Rig[] {
    const cond = archiveWhereClause("archived_at", filter);
    const where = cond ? `WHERE ${cond}` : "";
    let rows: RigRow[];
    try { observe?.("begin"); } catch { /* Best-effort measurement only. */ }
    try {
      rows = this.db.prepare(`SELECT * FROM rigs ${where} ORDER BY created_at`).all() as RigRow[];
    } catch (error) {
      try { observe?.("end", true); } catch { /* Preserve the actual query error. */ }
      throw error;
    }
    try { observe?.("end", false); } catch { /* Preserve the query result. */ }
    return rows.map((r) => this.rowToRig(r));
  }

  findRigsByName(name: string): Rig[] {
    const rows = this.db
      .prepare("SELECT * FROM rigs WHERE name = ? ORDER BY created_at")
      .all(name) as RigRow[];
    return rows.map((r) => this.rowToRig(r));
  }

  /** A rig ref that is an id OR a name (`--rig <ref>`, a restore source): the text is looked up as an id and is never branded itself. The id of a hit
   *  is the stored row's (a RigId from the persistence boundary); a name finds nothing here and the caller goes on to look it up as a name. */
  findRigByIdText(ref: string): { rig: Rig; archived: boolean } | null {
    const row = this.db.prepare("SELECT * FROM rigs WHERE id = ?").get(ref) as (RigRow & { archived_at?: string | null }) | undefined;
    if (!row) return null;
    return { rig: this.rowToRig(row), archived: this.hasRigColumn("archived_at") && row.archived_at != null };
  }

  /** #174: seat-ref resolution sees only unarchived rigs, as default reads do since migration 042. */
  findUnarchivedRigsByName(name: string): Rig[] {
    const archived = this.hasRigColumn("archived_at") ? " AND archived_at IS NULL" : "";
    const rows = this.db
      .prepare(`SELECT * FROM rigs WHERE name = ?${archived} ORDER BY created_at`)
      .all(name) as RigRow[];
    return rows.map((r) => this.rowToRig(r));
  }

  getRigSummaries(filter?: RigArchiveFilter): { id: RigId; name: string; nodeCount: number; latestSnapshotAt: StoredTime | null; latestSnapshotId: string | null; hasServices: boolean; archivedAt: StoredTime | null }[] {
    const cond = archiveWhereClause("r.archived_at", filter);
    const where = cond ? `WHERE ${cond}` : "";
    const rows = this.db.prepare(`
      SELECT
        r.id,
        r.name,
        r.archived_at AS archived_at,
        (SELECT COUNT(*) FROM nodes n WHERE n.rig_id = r.id) AS node_count,
        EXISTS(SELECT 1 FROM rig_services rs WHERE rs.rig_id = r.id) AS has_services,
        ls.id AS latest_snapshot_id,
        ls.created_at AS latest_snapshot_at
      FROM rigs r
      LEFT JOIN snapshots ls ON ls.id = (
        SELECT s2.id FROM snapshots s2
        WHERE s2.rig_id = r.id
        ORDER BY s2.created_at DESC, s2.id DESC
        LIMIT 1
      )
      ${where}
      ORDER BY r.created_at
    `).all() as { id: RigId; name: string; archived_at: string | null; node_count: number; has_services: number; latest_snapshot_id: string | null; latest_snapshot_at: string | null }[];

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      nodeCount: r.node_count,
      hasServices: r.has_services === 1,
      latestSnapshotAt: r.latest_snapshot_at === null ? null : storedTimeOf(r.latest_snapshot_at),
      latestSnapshotId: r.latest_snapshot_id,
      archivedAt: r.archived_at === null ? null : storedTimeOf(r.archived_at),
    }));
  }

  /**
   * OPR.0.3.3.19 - soft-archive a rig: sets `archived_at`. The rigs row,
   * topology rows, and snapshots are all RETAINED (this is NOT the delete
   * path - contrast deleteRig). Returns false if the rig was already archived.
   */
  archiveRig(rigId: RigId): boolean {
    const result = this.db
      .prepare("UPDATE rigs SET archived_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND archived_at IS NULL")
      .run(rigId);
    return result.changes > 0;
  }

  /** OPR.0.3.3.19 - reverse archive: clears `archived_at`. Returns false if not archived. */
  unarchiveRig(rigId: RigId): boolean {
    const result = this.db
      .prepare("UPDATE rigs SET archived_at = NULL, updated_at = datetime('now') WHERE id = ? AND archived_at IS NOT NULL")
      .run(rigId);
    return result.changes > 0;
  }

  deleteRig(rigId: RigId): boolean {
    return this.db.prepare("DELETE FROM rigs WHERE id = ?").run(rigId).changes > 0;
  }

  deleteNode(nodeId: NodeId): boolean {
    return this.db.prepare("DELETE FROM nodes WHERE id = ?").run(nodeId).changes > 0;
  }

  /** Facts only: the rig being torn down and the rigs whose services record names the project. Creation order is the creation moment
   *  (storedInstantMs, so differently spelled times compare by the moment), then insertion (rowid), so two generations created in the
   *  same second still have an order. A creation time, or a present archive time, that no reading parses is not a fact: the read is
   *  "unreadable" (workspaces-43k2.4.4 R1). Any failure to read is "unreadable". */
  readServicesProjectUsers(rigId: RigId, projectName: string): ServicesProjectUsers {
    try {
      if (!this.hasRigColumn("archived_at")) return { kind: "unreadable", reason: "the rigs table has no archived_at column" };
      const rows = this.db.prepare(`
        SELECT id, name, archived_at, created_at, rowid AS insertion FROM rigs
        WHERE id = ? OR id IN (SELECT rig_id FROM rig_services WHERE project_name = ?)
      `).all(rigId, projectName) as { id: RigId; name: string; archived_at: string | null; created_at: string | null; insertion: number }[];
      const read: { id: RigId; name: string; archived: boolean; createdMs: number; insertion: number }[] = [];
      for (const row of rows) {
        const createdMs = storedInstantMs(row.created_at);
        if (createdMs === null) return { kind: "unreadable", reason: `rig ${row.id} has a created_at no reading parses: '${row.created_at ?? ""}'` };
        if (row.archived_at !== null && storedInstantMs(row.archived_at) === null) {
          return { kind: "unreadable", reason: `rig ${row.id} has a archived_at no reading parses: '${row.archived_at}'` };
        }
        read.push({ id: row.id, name: row.name, archived: row.archived_at !== null, createdMs, insertion: row.insertion });
      }
      read.sort((a, b) => a.createdMs - b.createdMs || a.insertion - b.insertion);
      const generations: ServicesGeneration[] = read.map((row, index) => ({ id: row.id, name: row.name, archived: row.archived, creationOrder: index + 1 }));
      const target = generations.find((generation) => generation.id === rigId);
      if (!target) return { kind: "unreadable", reason: `no rig record for ${rigId}` };
      return { kind: "read", target, others: generations.filter((generation) => generation.id !== rigId) };
    } catch (err) {
      return { kind: "unreadable", reason: err instanceof Error ? err.message : String(err) };
    }
  }

  getServicesRecord(rigId: RigId): RigServicesRecord | null {
    const row = this.db.prepare("SELECT * FROM rig_services WHERE rig_id = ?").get(rigId) as RigServicesRow | undefined;
    return row ? this.rowToServicesRecord(row) : null;
  }

  updateServicesReceipt(rigId: RigId, latestReceiptJson: string | null): RigServicesRecord | null {
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      UPDATE rig_services
      SET latest_receipt_json = ?, updated_at = ?
      WHERE rig_id = ?
    `).run(latestReceiptJson, now, rigId);

    if (result.changes === 0) return null;
    return this.getServicesRecord(rigId);
  }

  /** PL-007 — defensive column probe on rigs (migration 038's
   *  workspace_json is absent in legacy test fixtures). */
  private hasRigColumn(columnName: string): boolean {
    try {
      return this.db.prepare("PRAGMA table_info(rigs)").all()
        .some((row) => (row as { name?: string }).name === columnName);
    } catch {
      return false;
    }
  }

  private rowToRig(row: RigRow): Rig {
    return {
      id: row.id,
      name: row.name,
      createdAt: timeTextOf(row.created_at),
      updatedAt: timeTextOf(row.updated_at),
    };
  }

  private rowToNode(row: NodeRow): Node {
    const packageRefs = readSavedPackageRefs(row.package_refs);
    const sessionSource = readSavedSessionSource(row.session_source_json);
    return {
      id: row.id,
      rigId: row.rig_id,
      logicalId: row.logical_id,
      role: row.role,
      runtime: row.runtime,
      model: row.model,
      effort: row.effort ?? null,
      // Present only when declared, so nodes (and the snapshots serialized from them) that never declared it are unchanged.
      ...(row.remote_control === 1 ? { remoteControl: true } : {}),
      ...(row.chrome === 1 ? { chrome: true } : {}),
      ...(row.ask_in_modal === 1 ? { askInModal: true } : {}),
      ...(row.code_mode === 1 ? { codeMode: true } : row.code_mode === 0 ? { codeMode: false } : {}),
      // Present only when set, so nodes (and their snapshots) on the daemon's own Claude home are unchanged.
      ...(row.claude_config_dir ? { claudeConfigDir: row.claude_config_dir } : {}),
      effortChoice: row.effort_choice ?? null,
      codexConfigProfile: row.codex_config_profile ?? null,
      permissionPolicy: row.permission_policy ?? null,
      cwd: row.cwd,
      surfaceHint: row.surface_hint ?? null,
      workspace: row.workspace ?? null,
      restorePolicy: row.restore_policy ?? null,
      packageRefs: packageRefs.value,
      podId: row.pod_id ?? null,
      agentRef: row.agent_ref ?? null,
      profile: row.profile ?? null,
      label: row.label ?? null,
      sessionSource: sessionSource.value,
      ...(packageRefs.unreadable ? { packageRefsUnreadable: packageRefs.unreadable } : {}),
      ...(sessionSource.unreadable ? { sessionSourceUnreadable: sessionSource.unreadable } : {}),
      resolvedSpecName: row.resolved_spec_name ?? null,
      resolvedSpecVersion: row.resolved_spec_version ?? null,
      resolvedSpecHash: row.resolved_spec_hash ?? null,
      occupantLifecycle: row.occupant_lifecycle as Node["occupantLifecycle"] ?? null,
      continuityOutcome: row.continuity_outcome as Node["continuityOutcome"] ?? null,
      handoverResult: row.handover_result as Node["handoverResult"] ?? null,
      previousOccupant: row.previous_occupant ?? null,
      handoverAt: row.handover_at == null ? null : timeTextOf(row.handover_at),
      createdAt: timeTextOf(row.created_at),
    };
  }

  private rowToEdge(row: EdgeRow): Edge {
    return {
      id: row.id,
      rigId: row.rig_id,
      sourceId: row.source_id,
      targetId: row.target_id,
      kind: row.kind,
      createdAt: timeTextOf(row.created_at),
    };
  }

  private rowToBinding(row: BindingRow): Binding {
    return {
      id: row.id,
      nodeId: row.node_id,
      attachmentType: (row.attachment_type as Binding["attachmentType"]) ?? "tmux",
      tmuxSession: row.tmux_session,
      tmuxWindow: row.tmux_window,
      tmuxPane: row.tmux_pane,
      terminalAddress: row.terminal_address ?? null,
      externalSessionName: row.external_session_name ?? null,
      updatedAt: timeTextOf(row.updated_at),
    };
  }

  private rowToServicesRecord(row: RigServicesRow): RigServicesRecord {
    return {
      rigId: row.rig_id,
      kind: row.kind as "compose",
      specJson: row.spec_json,
      rigRoot: row.rig_root,
      composeFile: row.compose_file,
      projectName: row.project_name,
      latestReceiptJson: row.latest_receipt_json ?? null,
      createdAt: storedTimeOf(row.created_at),
      updatedAt: storedTimeOf(row.updated_at),
    };
  }

  canStore(declaration: StorableSeatDeclaration): boolean {
    return this.hasNodeColumn(NODE_COLUMN_OF[declaration]);
  }

  private hasNodeColumn(columnName: string): boolean {
    return this.db.prepare("PRAGMA table_info(nodes)").all()
      .some((row) => (row as { name?: string }).name === columnName);
  }
}

// -- Raw DB row types (snake_case) --

interface RigRow {
  id: RigId;
  name: string;
  created_at: string;
  updated_at: string;
}

interface NodeRow {
  id: NodeId;
  rig_id: RigId;
  logical_id: LogicalId;
  role: string | null;
  runtime: string | null;
  model: string | null;
  effort?: string | null;
  remote_control?: number | null;
  chrome?: number | null;
  ask_in_modal?: number | null;
  code_mode?: number | null;
  claude_config_dir?: string | null;
  effort_choice?: string | null;
  codex_config_profile?: string | null;
  permission_policy?: string | null;
  cwd: string | null;
  surface_hint: string | null;
  workspace: string | null;
  restore_policy: string | null;
  package_refs: string | null;
  pod_id: string | null;
  agent_ref: string | null;
  profile: string | null;
  label: string | null;
  session_source_json?: string | null;
  resolved_spec_name: string | null;
  resolved_spec_version: string | null;
  resolved_spec_hash: string | null;
  occupant_lifecycle: string | null;
  continuity_outcome: string | null;
  handover_result: string | null;
  previous_occupant: string | null;
  handover_at: string | null;
  created_at: string;
}

interface EdgeRow {
  id: string;
  rig_id: RigId;
  source_id: NodeId;
  target_id: NodeId;
  kind: string;
  created_at: string;
}

interface BindingRow {
  id: string;
  node_id: NodeId;
  attachment_type: string | null;
  tmux_session: SessionName | null;
  tmux_window: string | null;
  tmux_pane: string | null;
  /** Absent on a database that stops before migration 121. */
  terminal_address?: string | null;
  external_session_name: SessionName | null;
  updated_at: string;
}

interface RigServicesRow {
  rig_id: RigId;
  kind: string;
  spec_json: string;
  rig_root: string;
  compose_file: string;
  project_name: string;
  latest_receipt_json: string | null;
  created_at: string;
  updated_at: string;
}
