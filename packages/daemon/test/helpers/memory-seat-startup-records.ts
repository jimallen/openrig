import type { SeatStartupRecords, StartupSnapshotRecord, SavedLaunchContext, NamedStartupSnapshot } from "../../src/domain/seat-startup-records.js";
import type { NodeStartupSnapshot } from "../../src/domain/snapshot-repository.js";
import type { StartupRigNames } from "../../src/domain/rig-ref.js";

/** In-memory startup facts for domain decisions; tests may seed each question independently. */
export class MemorySeatStartupRecords implements SeatStartupRecords {
  sharesConnectionWith(): boolean { return false; }
  own: NodeStartupSnapshot | null = null;
  launch: SavedLaunchContext = { kind: "missing" };
  snapshots: StartupSnapshotRecord[] = [];
  named: NamedStartupSnapshot = { kind: "missing" };
  ownSnapshot(): NodeStartupSnapshot | null { return this.own; }
  launchContext(): SavedLaunchContext { return this.launch; }
  hasContext(): boolean { return this.launch.kind !== "missing"; }
  snapshotCopies(): Iterable<StartupSnapshotRecord> { return this.snapshots; }
  namedSnapshot(): NamedStartupSnapshot { return this.named; }
}

export const memoryStartupRigNames: StartupRigNames = {
  sharesConnectionWith: () => false,
  nameOf: () => undefined,
  refs: { findRigById: () => null, findUnarchivedRigsByName: () => [] },
};
