import { SqliteRunningNameFacts } from "./sqlite-running-name-facts.js";
import type Database from "better-sqlite3";
import { RigRepository } from "../domain/rig-repository.js";
import { SqliteRigRepositoryRecords } from "./sqlite-rig-repository-records.js";
import { makeRunningSessionCounter, type LifecycleHeld } from "../domain/running-name-guard.js";
import type { SeatInventory } from "../domain/node-inventory.js";
import { rigAdviceHandle } from "../domain/rig-ref.js";
import { bundleInstallContextFromRows, type BundleInstallContext } from "../domain/bundle/bundle-install-context.js";
import type { BundleInstallFacts } from "../domain/bundle/bundle-install-facts.js";

export class SqliteBundleInstallFacts implements BundleInstallFacts {
  private readonly db: Database.Database;
  private readonly inventory: SeatInventory;
  constructor(db: Database.Database, inventory: SeatInventory) {
    this.db = db;
    this.inventory = inventory;
  }

  contextOf(rigName: string, offered: BundleInstallContext["offered"], lifecycleHeld?: LifecycleHeld): BundleInstallContext {
    const running = makeRunningSessionCounter(new SqliteRunningNameFacts(this.db, this.db), this.inventory, lifecycleHeld);
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(this.db));
    const unarchived = new Set(rigs.findUnarchivedRigsByName(rigName).map(rig => rig.id));
    return bundleInstallContextFromRows(rigName, offered, rigs.findRigsByName(rigName), unarchived, running,
      rigId => (this.db.prepare("SELECT source_ref FROM bootstrap_runs WHERE rig_id = ? ORDER BY created_at DESC LIMIT 1")
        .get(rigId) as { source_ref: string } | undefined)?.source_ref ?? null,
      rigId => rigAdviceHandle(rigs, rigId, rigName));
  }
}
