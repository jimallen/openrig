import { SqliteSnapshotCapture } from "./sqlite-snapshot-capture.js";
import { captureSeatFromCurrentState } from "../domain/rehydrate-eligibility.js";
import type { SeatRehydrateCapture } from "../domain/rehydrate-snapshot-facts.js";
import { sqliteRehydrateSnapshotFacts } from "./sqlite-startup-read-ports.js";

/** Transitional command adapter; snapshot and event remain atomic inside SnapshotCapture. */
export class SqliteSeatRehydrateCapture extends SqliteSnapshotCapture implements SeatRehydrateCapture {
  private readonly dependencies: ConstructorParameters<typeof SqliteSnapshotCapture>[0];
  constructor(dependencies: ConstructorParameters<typeof SqliteSnapshotCapture>[0]) {
    super(dependencies);
    this.dependencies = dependencies;
  }
  captureCurrentStateForSeat(...args: Parameters<SeatRehydrateCapture["captureCurrentStateForSeat"]>): ReturnType<SeatRehydrateCapture["captureCurrentStateForSeat"]> {
    const [events, history, rig, node, occupants] = args;
    return captureSeatFromCurrentState(sqliteRehydrateSnapshotFacts(this.dependencies.db), events, history, this, rig, node, occupants);
  }
}
