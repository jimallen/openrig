// workspaces-pocg.8 F2: the SQLite side of the LiveRigTopology port (domain/bundle/bundle-export-conformance.ts): the logical ids of the nodes
// the daemon has on record for a rig, by the rig's name. It moved here from routes/bundles.ts, where it was a raw query in the route.
import type Database from "better-sqlite3";
import type { LiveRigTopology } from "../domain/bundle/bundle-export-conformance.js";
import type { RigRepository } from "../domain/rig-repository.js";
import { resolveRigReference } from "../domain/rig-ref.js";

export class SqliteLiveRigTopology implements LiveRigTopology {
  private readonly db: Database.Database;
  private readonly rigRepo: RigRepository;
  constructor(db: Database.Database, rigRepo: RigRepository) {
    this.db = db;
    this.rigRepo = rigRepo;
  }

  liveLogicalIds(rigName: string): readonly (string | null)[] | null {
    const resolved = resolveRigReference(this.rigRepo, rigName);
    if (resolved.kind !== "found") return null;
    const rows = this.db
      .prepare("SELECT logical_id FROM nodes WHERE rig_id = ?")
      .all(resolved.rig.id) as { logical_id: string | null }[];
    return rows.map((r) => r.logical_id);
  }
}
