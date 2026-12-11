import type Database from "better-sqlite3";
import { SqliteAppliedLaunchObservations } from "./sqlite-applied-launch-observations.js";
import type { PermissionDriftFacts } from "../domain/permission-drift-facts.js";
import type { NodeId } from "../domain/node-id.js";

export class SqlitePermissionDriftFacts implements PermissionDriftFacts {
  private readonly db: Database.Database;
  private readonly observations: SqliteAppliedLaunchObservations;
  constructor(db: Database.Database) {
    this.db = db;
    this.observations = new SqliteAppliedLaunchObservations(db);
  }

  of(nodeId: NodeId): ReturnType<PermissionDriftFacts["of"]> {
    const node = this.db.prepare("SELECT runtime, cwd FROM nodes WHERE id = ?").get(nodeId) as {
      runtime: string | null;
      cwd: string | null;
    } | undefined;
    return node ? { runtime: node.runtime, cwd: node.cwd, applied: this.observations.readCurrent(nodeId) } : null;
  }
}
