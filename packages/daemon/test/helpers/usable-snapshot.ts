import { isRestoreUsableSnapshot, type RestoreUsableSnapshot, type Snapshot, type SnapshotData } from "../../src/domain/snapshot-repository.js";

/** Narrow a stored snapshot to RestoreUsableSnapshot via the domain decoder (zero casts), failing loud if null or unusable. */
export function usableSnapshot(snapshot: Snapshot | null | undefined): RestoreUsableSnapshot {
  if (!snapshot) throw new Error("expected snapshot to be present");
  if (!isRestoreUsableSnapshot(snapshot)) throw new Error(`expected snapshot ${snapshot.id} to be restore-usable`);
  return snapshot;
}

/** Narrow a stored snapshot and return its validated SnapshotData (zero casts). */
export function usableSnapshotData(snapshot: Snapshot | null | undefined): SnapshotData {
  return usableSnapshot(snapshot).data;
}
