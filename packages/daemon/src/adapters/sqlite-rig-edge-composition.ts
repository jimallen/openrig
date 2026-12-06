import type Database from "better-sqlite3";
import type { EventBus } from "../domain/event-bus.js";
import { RigEdgeService, type RigEdgeServiceDeps } from "../domain/rig-edge-service.js";
import type { RigRecords } from "../domain/rig-records.js";
import type { RigRepository } from "../domain/rig-repository.js";

export interface RigEdgeCompositionDeps extends RigEdgeServiceDeps {
  db: Database.Database;
  rigRepo: RigRepository;
  eventBus: EventBus;
  rigRecords: RigRecords;
}

/**
 * Composes `RigEdgeService` over one SQLite connection, checking that `rigRecords` shares `db`
 * at the composition edge so the domain service holds no `better-sqlite3` handle.
 */
export function composeRigEdgeService(deps: RigEdgeCompositionDeps): RigEdgeService {
  if (!deps.rigRecords.sharesConnectionWith(deps.db)) throw new Error("RigEdgeService: rigRecords must share the same db handle");
  return new RigEdgeService({ rigRepo: deps.rigRepo, eventBus: deps.eventBus, rigRecords: deps.rigRecords });
}
