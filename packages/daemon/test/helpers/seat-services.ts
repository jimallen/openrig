import { SeatStatusService } from "../../src/domain/seat-status-service.js";
import { SeatSwitchClientService as DomainSeatSwitchClientService } from "../../src/domain/seat-switch-client-service.js";
import { SeatHandoverPlanner as DomainSeatHandoverPlanner } from "../../src/domain/seat-handover-planner.js";
import { SeatHandoverService as DomainSeatHandoverService } from "../../src/domain/seat-handover-service.js";

type SwitchDeps = Omit<ConstructorParameters<typeof DomainSeatSwitchClientService>[0], "statusService">;
type PlannerDeps = Omit<ConstructorParameters<typeof DomainSeatHandoverPlanner>[0], "statusService">;
type HandoverDeps = Omit<ConstructorParameters<typeof DomainSeatHandoverService>[0], "statusService" | "planner" | "persistence"> & {
  seatHandoverPersistence: import("../../src/domain/seat-handover-persistence.js").SeatHandoverPersistenceFactory;
};

/** Test-only direct domain construction; connection guards are exercised through the edge composers. */
export class SeatSwitchClientService extends DomainSeatSwitchClientService {
  constructor(deps: SwitchDeps) {
    super({ ...deps, statusService: new SeatStatusService(deps) });
  }
}

export class SeatHandoverPlanner extends DomainSeatHandoverPlanner {
  constructor(deps: PlannerDeps) {
    super({ ...deps, statusService: new SeatStatusService(deps) });
  }
}

export class SeatHandoverService extends DomainSeatHandoverService {
  constructor(deps: HandoverDeps) {
    const persistence = deps.seatHandoverPersistence(deps);
    const statusDeps = { rigRepo: deps.rigRepo, eventLog: deps.eventBus.eventLog, inventory: deps.inventory,
      nativePermissions: deps.nativePermissions, launchObservations: deps.launchObservations };
    const statusService = new SeatStatusService(statusDeps);
    const planner = new DomainSeatHandoverPlanner({ ...statusDeps, statusService });
    super({ ...deps, statusService, planner, persistence });
  }
}
