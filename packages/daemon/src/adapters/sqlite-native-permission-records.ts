import type Database from "better-sqlite3";
import type {
  LaunchDefaultFacts, NativePermissionRecords, NativePermissionSelectionRecord, NodePermissionPolicy, RigPermissionPolicy,
} from "../domain/native-permission-records.js";
import type { NodeId } from "../domain/node-id.js";
import type { RigId } from "../domain/rig-id.js";
import { timeTextOf } from "../domain/time-values.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";

/** The native permission records in the daemon database (workspaces-pocg.15.4): the SQL NativePermissionStore ran before the port. */
export class SqliteNativePermissionRecords implements NativePermissionRecords {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
  }

  selectionOf(nodeId: NodeId): NativePermissionSelectionRecord | null {
    const row = this.db.prepare("SELECT * FROM node_permission_selections WHERE node_id = ?").get(nodeId) as {
      runtime: string; mode: string; actor: string; reason: string; updated_at: string;
    } | undefined;
    if (!row) return null;
    return { runtime: row.runtime, mode: row.mode, actor: row.actor, reason: row.reason, updatedAt: timeTextOf(row.updated_at) };
  }

  saveSelection(nodeId: NodeId, selection: { runtime: string; mode: string }, actor: string, reason: string): void {
    this.db.prepare(`INSERT INTO node_permission_selections (node_id, runtime, mode, actor, reason, updated_at)
      VALUES (?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(node_id) DO UPDATE SET runtime=excluded.runtime, mode=excluded.mode,
        actor=excluded.actor, reason=excluded.reason, updated_at=excluded.updated_at`)
      .run(nodeId, selection.runtime, selection.mode, actor, reason);
  }

  clearSelection(nodeId: NodeId): void {
    this.db.prepare("DELETE FROM node_permission_selections WHERE node_id = ?").run(nodeId);
  }

  launchDefaultFactsOf(nodeId: NodeId): LaunchDefaultFacts | undefined {
    const row = this.db.prepare(`SELECT r.name, n.permission_policy AS member_policy,
        r.permission_policy AS rig_policy, n.codex_config_profile AS profile
        FROM nodes n JOIN rigs r ON r.id = n.rig_id WHERE n.id = ?`).get(nodeId) as {
          name: string; member_policy: string | null; rig_policy: string | null; profile: string | null;
        } | undefined;
    if (!row) return undefined;
    return { rigName: row.name, memberPolicy: row.member_policy, rigPolicy: row.rig_policy, codexProfile: row.profile };
  }

  nodePolicyOf(nodeId: NodeId): NodePermissionPolicy | undefined {
    const row = this.db.prepare(
      "SELECT permission_policy, policy_launch_posture, rig_id FROM nodes WHERE id = ?"
    ).get(nodeId) as {
      permission_policy?: string | null;
      policy_launch_posture?: string | null;
      rig_id?: RigId | null;
    } | undefined;
    if (!row) return undefined;
    return { permissionPolicy: row.permission_policy ?? null, launchPosture: row.policy_launch_posture ?? null, rigId: row.rig_id ?? null };
  }

  rigPolicyOf(rigId: RigId): RigPermissionPolicy | undefined {
    const row = this.db.prepare(
      "SELECT permission_policy, rig_policy_launch_posture FROM rigs WHERE id = ?"
    ).get(rigId) as {
      permission_policy?: string | null;
      rig_policy_launch_posture?: string | null;
    } | undefined;
    if (!row) return undefined;
    return { permissionPolicy: row.permission_policy ?? null, launchPosture: row.rig_policy_launch_posture ?? null };
  }
}
