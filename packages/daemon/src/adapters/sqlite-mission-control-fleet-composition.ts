import type Database from "better-sqlite3";
import {
  MissionControlFleetCliCapability,
  type CliCapabilityDeps,
} from "../domain/mission-control/mission-control-fleet-cli-capability.js";
import type { QueueItems } from "../domain/queue-items.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";

export interface MissionControlFleetCompositionDeps extends Omit<CliCapabilityDeps, "queueItems"> {
  db: Database.Database;
  queueItems: Pick<QueueItems, "fleetRigQueueRows">;
}

/**
 * Composes `MissionControlFleetCliCapability` over one SQLite connection, verifying
 * `queueItems` shares `db` at the composition edge so the domain holds no `better-sqlite3` handle.
 */
export function composeMissionControlFleetCliCapability(
  deps: MissionControlFleetCompositionDeps,
): MissionControlFleetCliCapability {
  if (!sqliteConnectionOf(deps.queueItems).sharesConnectionWith(deps.db)) {
    throw new Error("MissionControlFleetCliCapability: Queue items must share the same db handle");
  }
  return new MissionControlFleetCliCapability({
    queueItems: deps.queueItems,
    eventBus: deps.eventBus,
    rigRepo: deps.rigRepo,
    probeRig: deps.probeRig,
    clock: deps.clock,
  });
}
