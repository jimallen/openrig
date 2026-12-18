import type Database from "better-sqlite3";
import { ulid } from "ulid";
import type { PodOptions, PodRepository } from "../domain/pod-repository.js";
import type { Pod } from "../domain/types.js";
import type { RigId } from "../domain/rig-id.js";
import { timeTextOf } from "../domain/time-values.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";

interface PodRow {
  id: string;
  rig_id: RigId;
  namespace: string;
  label: string;
  summary: string | null;
  continuity_policy_json: string | null;
  created_at: string;
}

/** The SQLite pods table behind the domain's PodRepository port (workspaces-yt9v): the former domain class, its SQL unchanged. */
export class SqlitePodRepository implements PodRepository {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
  }

  /**
   * Create a pod within a rig.
   * @param rigId - parent rig id
   * @param label - human-readable pod label
   * @param opts - optional summary and continuity policy JSON
   * @returns the created Pod
   */
  createPod(rigId: RigId, namespace: string, label: string, opts?: PodOptions): Pod {
    const id = ulid();
    this.db
      .prepare(
        "INSERT INTO pods (id, rig_id, namespace, label, summary, continuity_policy_json) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(id, rigId, namespace, label, opts?.summary ?? null, opts?.continuityPolicyJson ?? null);

    return this.rowToPod(
      this.db.prepare("SELECT * FROM pods WHERE id = ?").get(id) as PodRow
    );
  }

  /**
   * Get a pod by id.
   * @param podId - pod id
   * @returns Pod or null if not found
   */
  getPod(podId: string): Pod | null {
    const row = this.db.prepare("SELECT * FROM pods WHERE id = ?").get(podId) as PodRow | undefined;
    return row ? this.rowToPod(row) : null;
  }

  /** Get a pod by rig and authored namespace. Returns null if not found. */
  getPodByNamespace(rigId: RigId, namespace: string): Pod | null {
    const row = this.db.prepare("SELECT * FROM pods WHERE rig_id = ? AND namespace = ?").get(rigId, namespace) as PodRow | undefined;
    return row ? this.rowToPod(row) : null;
  }

  /**
   * Get all pods for a rig.
   * @param rigId - rig id
   * @returns array of Pods ordered by creation time
   */
  getPodsForRig(rigId: RigId): Pod[] {
    const rows = this.db
      .prepare("SELECT * FROM pods WHERE rig_id = ? ORDER BY created_at")
      .all(rigId) as PodRow[];
    return rows.map((r) => this.rowToPod(r));
  }

  /** A rig's pods in rowid order: the order the domain's own SQL read them in before workspaces-4p5j (no ORDER BY over a
   *  rowid table that no index serves for rig_id alone), stated here so the order a snapshot keeps does not rest on a plan. */
  getPodsForRigInRecordOrder(rigId: RigId): Pod[] {
    const rows = this.db
      .prepare("SELECT * FROM pods WHERE rig_id = ? ORDER BY rowid")
      .all(rigId) as PodRow[];
    return rows.map((r) => this.rowToPod(r));
  }

  /**
   * Delete a pod by id.
   * Nodes with this pod_id will have pod_id set to NULL (ON DELETE SET NULL).
   * @param podId - pod id
   */
  deletePod(podId: string): boolean {
    return this.db.prepare("DELETE FROM pods WHERE id = ?").run(podId).changes > 0;
  }

  private rowToPod(row: PodRow): Pod {
    return {
      id: row.id,
      rigId: row.rig_id,
      namespace: row.namespace,
      label: row.label,
      summary: row.summary,
      continuityPolicyJson: row.continuity_policy_json,
      createdAt: timeTextOf(row.created_at),
    };
  }
}
