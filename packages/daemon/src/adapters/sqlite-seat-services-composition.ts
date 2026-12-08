import { SeatStatusService } from "../domain/seat-status-service.js";
import { SeatSwitchClientService } from "../domain/seat-switch-client-service.js";
import { SeatHandoverPlanner } from "../domain/seat-handover-planner.js";
import { SeatHandoverService } from "../domain/seat-handover-service.js";
import type { ComposedRigRepository } from "./compose-rig-repository.js";
import { sqliteConnectionForEventLog } from "./sqlite-rig-event-log.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";

type StatusDeps = Omit<ConstructorParameters<typeof SeatStatusService>[0], "rigRepo">;
type SwitchDeps = Omit<ConstructorParameters<typeof SeatSwitchClientService>[0], "rigRepo" | "statusService">;
type PlannerDeps = Omit<ConstructorParameters<typeof SeatHandoverPlanner>[0], "rigRepo" | "statusService">;
type HandoverDeps = Omit<ConstructorParameters<typeof SeatHandoverService>[0], "rigRepo" | "statusService" | "planner" | "persistence"> & {
  seatHandoverPersistence: import("../domain/seat-handover-persistence.js").SeatHandoverPersistenceFactory & { sharesConnectionWith(handle: unknown): boolean };
};

export function composeSeatStatusService(rig: ComposedRigRepository, deps: StatusDeps): SeatStatusService {
  if (!rig.connection.isConnectionSharedBy(sqliteConnectionForEventLog(deps.eventLog))) throw new Error("SeatStatusService: the event log must write through the same database connection as the rig repository's");
  if (!rig.connection.isConnectionSharedBy(sqliteConnectionOf(deps.nativePermissions.permissionRecords))) throw new Error("SeatStatusService: nativePermissions must share the same db handle");
  if (!rig.connection.isConnectionSharedBy(sqliteConnectionOf(deps.launchObservations))) throw new Error("SeatStatusService: launchObservations must share the same db handle");
  return new SeatStatusService({ ...deps, rigRepo: rig.repository });
}

export function composeSeatSwitchClientService(rig: ComposedRigRepository, deps: SwitchDeps): SeatSwitchClientService {
  if (!rig.connection.isConnectionSharedBy(sqliteConnectionOf(deps.nativePermissions.permissionRecords))) throw new Error("SeatSwitchClientService: nativePermissions must share the same db handle");
  if (!rig.connection.isConnectionSharedBy(sqliteConnectionOf(deps.launchObservations))) throw new Error("SeatSwitchClientService: launchObservations must share the same db handle");
  const statusService = composeSeatStatusService(rig, deps);
  return new SeatSwitchClientService({ ...deps, host: deps.host, rigRepo: rig.repository, statusService });
}

export function composeSeatHandoverPlanner(rig: ComposedRigRepository, deps: PlannerDeps): SeatHandoverPlanner {
  if (!rig.connection.isConnectionSharedBy(sqliteConnectionOf(deps.nativePermissions.permissionRecords))) throw new Error("SeatHandoverPlanner: nativePermissions must share the same db handle");
  if (!rig.connection.isConnectionSharedBy(sqliteConnectionOf(deps.launchObservations))) throw new Error("SeatHandoverPlanner: launchObservations must share the same db handle");
  const statusService = composeSeatStatusService(rig, deps);
  return new SeatHandoverPlanner({ ...deps, rigRepo: rig.repository, statusService });
}

export function composeSeatHandoverService(rig: ComposedRigRepository, deps: HandoverDeps): SeatHandoverService {
  if (!rig.connection.isConnectionSharedBy(sqliteConnectionOf(deps.nativePermissions.permissionRecords))) throw new Error("SeatHandoverService: nativePermissions must share the same db handle");
  if (!rig.connection.isConnectionSharedBy(sqliteConnectionOf(deps.launchObservations))) throw new Error("SeatHandoverService: launchObservations must share the same db handle");
  if (!rig.connection.isConnectionSharedBy(deps.seatHandoverPersistence)) throw new Error("SeatHandoverService: rigRepo must share the same db handle");
  const persistence = deps.seatHandoverPersistence({ ...deps, rigRepo: rig.repository });
  const statusDeps = { inventory: deps.inventory, nativePermissions: deps.nativePermissions, launchObservations: deps.launchObservations, eventLog: deps.eventBus.eventLog };
  const statusService = composeSeatStatusService(rig, statusDeps);
  const planner = composeSeatHandoverPlanner(rig, statusDeps);
  return new SeatHandoverService({ ...deps, host: deps.host, rigRepo: rig.repository, statusService, planner, persistence });
}
