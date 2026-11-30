import type { SeatStartupRecords, StartupSnapshotRecord, SavedLaunchContext, NamedStartupSnapshot, RestoreContextFields } from "../../src/domain/seat-startup-records.js";
import type { NodeStartupSnapshot } from "../../src/domain/snapshot-repository.js";
import type { StartupRigNames } from "../../src/domain/rig-ref.js";

/** In-memory startup facts for domain decisions; tests may seed each question independently. */
export class MemorySeatStartupRecords implements SeatStartupRecords {
  own: NodeStartupSnapshot | null = null;
  launch: SavedLaunchContext = { kind: "missing" };
  snapshots: StartupSnapshotRecord[] = [];
  named: NamedStartupSnapshot = { kind: "missing" };
  restoreFields: RestoreContextFields | null = null;
  ownSnapshot(): NodeStartupSnapshot | null { return this.own; }
  launchContext(): SavedLaunchContext { return this.launch; }
  restoreContextFields(): RestoreContextFields | null { return this.restoreFields; }
  hasContext(): boolean { return this.launch.kind !== "missing"; }
  snapshotCopies(): Iterable<StartupSnapshotRecord> { return this.snapshots; }
  namedSnapshot(): NamedStartupSnapshot { return this.named; }
}

export const memoryStartupRigNames: StartupRigNames = {
  nameOf: () => undefined,
  refs: { findRigById: () => null, findUnarchivedRigsByName: () => [] },
};
