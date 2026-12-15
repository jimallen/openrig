// workspaces-pocg.9.52 (Hex T2f S9): the SQLite side of the workflow rig directory port (domain/workflow/workflow-rig-directory.ts). Each statement is
// moved here unchanged from where the workflow domain ran it on a raw database handle: workflow-runtime.ts (registered rig names, rig registered,
// session status), workflow-role-context.ts (bound rig id, role coverage) and workflow-projector.ts (node runtime).
import type Database from "better-sqlite3";
import type { NodeId } from "../domain/node-id.js";
import type { RigId } from "../domain/rig-id.js";
import { resolveRigReference, type RigRefLookup, type RigReferenceResolution } from "../domain/rig-ref.js";
import type { WorkflowRigDirectory } from "../domain/workflow/workflow-rig-directory.js";
import { dbRigLookup } from "./sqlite-rig-ref-lookup.js";

export class SqliteWorkflowRigDirectory implements WorkflowRigDirectory {
  private readonly db: Database.Database;
  private readonly rigLookup: RigRefLookup;
  constructor(db: Database.Database) {
    this.db = db;
    this.rigLookup = dbRigLookup(db);
  }

  private hasArchivedAtColumn(): boolean {
    return (this.db.prepare(`PRAGMA table_info(rigs)`).all() as { name: string }[]).some(
      (col) => col.name === "archived_at",
    );
  }

  registeredRigNames(): string[] {
    const whereArchived = this.hasArchivedAtColumn() ? " WHERE archived_at IS NULL" : "";
    return (
      this.db.prepare(`SELECT DISTINCT name FROM rigs${whereArchived} ORDER BY name`).all() as { name: string }[]
    ).map((r) => r.name);
  }

  resolveRig(ref: string): RigReferenceResolution {
    return resolveRigReference(this.rigLookup, ref);
  }

  isRigRegistered(ref: string): boolean {
    return this.resolveRig(ref).kind === "found";
  }

  boundRigId(ref: string): RigId | null {
    const resolved = this.resolveRig(ref);
    return resolved.kind === "found" ? resolved.rig.id : null;
  }

  rigDeclaresRole(rigRef: string, role: string): boolean {
    const rigId = this.boundRigId(rigRef);
    if (!rigId) return false;
    const row = this.db
      .prepare(`SELECT COUNT(*) as c FROM nodes WHERE rig_id = ? AND role = ?`)
      .get(rigId, role) as { c: number };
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
    // Q002 (workspaces-q0ygw.3.7): fail closed unless the rig has an explicit registered
    // workspace_json.workspaceRoot — never fall back to install_root or a single node's cwd.
    const rigId = this.boundRigId(rigName);
    if (!rigId) return null;
    const cols = new Set(
      (this.db.prepare(`PRAGMA table_info(rigs)`).all() as { name: string }[]).map((c) => c.name),
    );
    if (!cols.has("workspace_json")) return null;
    const row = this.db
      .prepare(`SELECT workspace_json FROM rigs WHERE id = ?`)
      .get(rigId) as { workspace_json: string | null } | undefined;
    if (!row?.workspace_json) return null;
    try {
      const parsed = JSON.parse(row.workspace_json) as { workspaceRoot?: unknown };
      if (typeof parsed.workspaceRoot === "string" && parsed.workspaceRoot.trim().length > 0) {
        return parsed.workspaceRoot;
      }
    } catch {
      return null;
    }
    return null;
  }
}
