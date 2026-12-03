import type Database from "better-sqlite3";
import { AppliedLaunchObservationStore } from "../domain/applied-launch-observation-store.js";
import type { PermissionDriftFacts } from "../domain/permission-drift-facts.js";
import type { NodeId } from "../domain/node-id.js";

export class SqlitePermissionDriftFacts implements PermissionDriftFacts {
  private readonly observations: AppliedLaunchObservationStore;
  constructor(private readonly db: Database.Database) {
    this.observations = new AppliedLaunchObservationStore(db);
  }

  of(nodeId: NodeId) {
    const node = this.db.prepare("SELECT runtime, cwd FROM nodes WHERE id = ?").get(nodeId) as {
      runtime: string | null;
      cwd: string | null;
    } | undefined;
    return node ? { runtime: node.runtime, cwd: node.cwd, applied: this.observations.readCurrent(nodeId) } : null;
  }
}
