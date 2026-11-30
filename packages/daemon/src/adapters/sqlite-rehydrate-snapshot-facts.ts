import type Database from "better-sqlite3";
import { assessCurrentStateRehydrateEligibility, snapshotMatchesCurrentOccupants } from "../domain/rehydrate-eligibility.js";
import type { RehydrateSnapshotFacts } from "../domain/rehydrate-snapshot-facts.js";

/** Transitional mixed SQL/policy delegation; workspaces-ij3o moves decisions to the domain. */
export class SqliteRehydrateSnapshotFacts implements RehydrateSnapshotFacts {
  constructor(private readonly db: Database.Database) {}
  matchesCurrentOccupants(...args: Parameters<RehydrateSnapshotFacts["matchesCurrentOccupants"]>): boolean {
    return snapshotMatchesCurrentOccupants(this.db, ...args);
  }
  assessCurrentState(...args: Parameters<RehydrateSnapshotFacts["assessCurrentState"]>) {
    return assessCurrentStateRehydrateEligibility(this.db, ...args);
  }
}
