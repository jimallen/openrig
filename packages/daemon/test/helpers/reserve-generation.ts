// workspaces-pocg.9.7.4: a test's stand-in for "the generation a launch reserves before its process starts", now that SessionRegistry no longer reserves one.
// Production reserves through LaunchGenerations (domain/launch-ledger.ts); a test that only needs a fresh generation id to hand to a registration asks the records
// whether the tenure ledger can be read (null when it cannot, as the launch path answers) and mints the id.
import { randomUUID } from "node:crypto";
import type { SessionRecords } from "../../src/domain/session-records.js";

export function reserveGeneration(records: SessionRecords): string | null {
  return records.tenureLedgerAvailable() ? randomUUID() : null;
}
