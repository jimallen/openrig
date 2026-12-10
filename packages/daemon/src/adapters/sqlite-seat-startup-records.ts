import type Database from "better-sqlite3";
import { storedTimeOf } from "../domain/time-values.js";
import type { NodeId } from "../domain/node-id.js";
import type { RigId } from "../domain/rig-id.js";
import type { NodeStartupSnapshot } from "../domain/snapshot-repository.js";
import type { NamedStartupSnapshot, RestoreContextField, RestoreContextFields, SavedLaunchContext, SeatStartupRecords, StartupSnapshotRecord } from "../domain/seat-startup-records.js";

interface ContextRow { projection_entries_json: string; resolved_files_json: string; startup_actions_json: string; runtime: string | null }

function decodeRestoreField(text: string): RestoreContextField {
  try { const value: unknown = JSON.parse(text); return { ok: true, value }; }
  catch (error) { return { ok: false, reason: error instanceof Error ? error.message : String(error) }; }
}

export class SqliteSeatStartupRecords implements SeatStartupRecords {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }
  sharesConnectionWith(connection: unknown): boolean { return this.db === connection; }

  ownSnapshot(nodeId: NodeId): NodeStartupSnapshot | null {
    const row = this.db.prepare("SELECT * FROM node_startup_context WHERE node_id = ?").get(nodeId) as ContextRow | undefined;
    if (!row) return null;
    const projectionEntries: unknown = JSON.parse(row.projection_entries_json);
    const resolvedStartupFiles: unknown = JSON.parse(row.resolved_files_json);
    const startupActions: unknown = JSON.parse(row.startup_actions_json);
    return { projectionEntries, resolvedStartupFiles, startupActions, runtime: row.runtime } as NodeStartupSnapshot;
  }

  launchContext(nodeId: NodeId): SavedLaunchContext {
    const row = this.db.prepare("SELECT projection_entries_json, resolved_files_json, startup_actions_json, runtime FROM node_startup_context WHERE node_id = ?").get(nodeId) as ContextRow | undefined;
    if (!row) return { kind: "missing" };
    try {
      return { kind: "readable", projectionEntries: JSON.parse(row.projection_entries_json), resolvedStartupFiles: JSON.parse(row.resolved_files_json),
        startupActions: JSON.parse(row.startup_actions_json), runtime: row.runtime, projectionText: row.projection_entries_json,
        filesText: row.resolved_files_json, actionsText: row.startup_actions_json };
    } catch (error) { return { kind: "unreadable", reason: error instanceof Error ? error.message : String(error) }; }
  }

  restoreContextFields(nodeId: NodeId): RestoreContextFields | null {
    const row = this.db.prepare("SELECT projection_entries_json, resolved_files_json, startup_actions_json, runtime FROM node_startup_context WHERE node_id = ?").get(nodeId) as ContextRow | undefined;
    return row ? { projectionEntries: decodeRestoreField(row.projection_entries_json), resolvedFiles: decodeRestoreField(row.resolved_files_json), startupActions: decodeRestoreField(row.startup_actions_json), runtime: row.runtime } : null;
  }

  hasContext(nodeId: NodeId): boolean {
    return this.db.prepare("SELECT 1 FROM node_startup_context WHERE node_id = ?").get(nodeId) !== undefined;
  }

  *snapshotCopies(rigId: RigId): Iterable<StartupSnapshotRecord> {
    const rows = this.db.prepare(`SELECT id, kind, created_at, NOT json_valid(data) AS damaged,
      CASE WHEN json_valid(data) THEN json_extract(data, '$.nodes') END AS nodes,
      CASE WHEN json_valid(data) THEN json_extract(data, '$.nodeStartupContext') END AS ctx
      FROM snapshots WHERE rig_id = ? ORDER BY created_at DESC, rowid DESC`).iterate(rigId) as IterableIterator<{
        id: string; kind: string; created_at: string; damaged: number; nodes: string | null; ctx: string | null;
      }>;
    for (const row of rows) {
      let nodes: unknown = null; let contexts: unknown = null;
      if (row.nodes && row.ctx) {
        try { nodes = JSON.parse(row.nodes); contexts = JSON.parse(row.ctx); } catch { /* unreadable fields do not name a copy */ }
      }
      yield { id: row.id, kind: row.kind, createdAt: storedTimeOf(row.created_at), damaged: !!row.damaged, nodes, contexts };
    }
  }

  namedSnapshot(snapshotId: string): NamedStartupSnapshot {
    const row = this.db.prepare("SELECT rig_id, data FROM snapshots WHERE id = ?").get(snapshotId) as { rig_id: RigId; data: string } | undefined;
    if (!row) return { kind: "missing" };
    try { return { kind: "readable", rigId: row.rig_id, data: JSON.parse(row.data) }; }
    catch { return { kind: "unreadable", rigId: row.rig_id }; }
  }
}
