import type { ComposedRigRepository } from "./compose-rig-repository.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";
import type { SessionRecords } from "../domain/session-records.js";
import { inventoryCaptureOptions, type InventoryCaptureOptions, type ShadowCapture } from "../domain/shadow-capture.js";

/** A capture label and the inventory it describes must read the same database. */
export function checkedInventoryCaptureOptions(
  records: SessionRecords,
  capture: ShadowCapture | undefined,
  composedRigRepo: ComposedRigRepository | undefined,
): InventoryCaptureOptions {
  if (capture && (!composedRigRepo || !composedRigRepo.connection.isConnectionSharedBy(sqliteConnectionOf(records)))) {
    throw new Error("inventory capture: sessionRecords must share the rig repository database connection");
  }
  return inventoryCaptureOptions(records, capture);
}
