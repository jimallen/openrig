import type { RigRepository } from "../domain/rig-repository.js";
import type { SessionRecords } from "../domain/session-records.js";
import { inventoryCaptureOptions, type ShadowCapture } from "../domain/shadow-capture.js";

/** A capture label and the inventory it describes must read the same database. */
export function checkedInventoryCaptureOptions(records: SessionRecords, capture: ShadowCapture | undefined, repo: RigRepository) {
  if (capture && !records.sharesConnectionWith(repo.db)) {
    throw new Error("inventory capture: sessionRecords must share the rig repository database connection");
  }
  return inventoryCaptureOptions(records, capture);
}
