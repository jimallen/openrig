// workspaces-pocg.9.52 (Hex T2f S9): the SQLite side of the workflow rig directory port (domain/workflow/workflow-rig-directory.ts). Each statement is
// moved here unchanged from where the workflow domain ran it on a raw database handle: workflow-runtime.ts (registered rig names, rig registered,
// session status), workflow-role-context.ts (bound rig id, role coverage) and workflow-projector.ts (node runtime).
import type Database from "better-sqlite3";
import type { NodeId } from "../domain/node-id.js";
import type { RigId } from "../domain/rig-id.js";
import type { WorkflowRigDirectory } from "../domain/workflow/workflow-rig-directory.js";

export class SqliteWorkflowRigDirectory implements WorkflowRigDirectory {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

  registeredRigNames(): string[] {
    return (this.db.prepare(`SELECT DISTINCT name FROM rigs ORDER BY name`).all() as { name: string }[]).map(
      (r) => r.name,
    );
  }

  isRigRegistered(name: string): boolean {
    return this.db.prepare(`SELECT id FROM rigs WHERE name = ? LIMIT 1`).get(name) !== undefined;
  }

  boundRigId(name: string): RigId | null {
    const rig = this.db
      .prepare(`SELECT id FROM rigs WHERE name = ? ORDER BY created_at LIMIT 1`)
      .get(name) as { id: RigId } | undefined;
    return rig ? rig.id : null;
  }

  rigDeclaresRole(rigName: string, role: string): boolean {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) as c FROM nodes n
         JOIN rigs r ON r.id = n.rig_id
        WHERE r.name = ? AND n.role = ?`,
      )
      .get(rigName, role) as { c: number };
    return row.c > 0;
  }

  nodeRuntime(nodeId: NodeId): string | null {
    const row = this.db.prepare("SELECT runtime FROM nodes WHERE id = ?").get(nodeId) as { runtime: string | null } | undefined;
    return row?.runtime ?? null;
  }

  sessionStatus(sessionId: string): string | undefined {
    const row = this.db.prepare(`SELECT s.status AS status FROM sessions s WHERE s.id = ?`).get(sessionId) as { status: string } | undefined;
    return row?.status;
  }

  rigWorkspaceRoot(rigName: string): string | null {
    const rigId = this.boundRigId(rigName);
    if (!rigId) return null;
    const cols = new Set(
      (this.db.prepare(`PRAGMA table_info(rigs)`).all() as { name: string }[]).map((c) => c.name),
    );
    if (cols.has("workspace_json")) {
      const row = this.db
        .prepare(`SELECT workspace_json FROM rigs WHERE id = ?`)
        .get(rigId) as { workspace_json: string | null } | undefined;
      if (row?.workspace_json) {
        try {
          const parsed = JSON.parse(row.workspace_json) as { workspaceRoot?: unknown };
          if (typeof parsed.workspaceRoot === "string" && parsed.workspaceRoot.trim().length > 0) {
            return parsed.workspaceRoot;
          }
        } catch {
          return null;
        }
      }
    }
    if (cols.has("install_root")) {
      const row = this.db
        .prepare(`SELECT install_root FROM rigs WHERE id = ?`)
        .get(rigId) as { install_root: string | null } | undefined;
      if (row?.install_root && row.install_root.trim().length > 0) {
        return row.install_root;
      }
    }
    const cwds = (
      this.db
        .prepare(`SELECT DISTINCT cwd FROM nodes WHERE rig_id = ? AND cwd IS NOT NULL AND cwd != ''`)
        .all(rigId) as { cwd: string }[]
    ).map((r) => r.cwd);
    return cwds.length === 1 ? cwds[0]! : null;
  }
}
