import { RigEdgeService } from "../domain/rig-edge-service.js";
import { RigLifecycleService } from "../domain/rig-lifecycle-service.js";
import { RigTeardownOrchestrator } from "../domain/rig-teardown.js";
import type { RigRecords } from "../domain/rig-records.js";
import type { ComposedRigRepository } from "./compose-rig-repository.js";

type CheckedRigRecords = RigRecords & { sharesConnectionWith(handle: unknown): boolean };
type EdgeDeps = Omit<ConstructorParameters<typeof RigEdgeService>[0], "rigRecords"> & { rigRecords: CheckedRigRecords };
type LifecycleDeps = Omit<ConstructorParameters<typeof RigLifecycleService>[0], "rigRepo" | "rigRecords"> & { rigRecords: CheckedRigRecords };
type TeardownDeps = Omit<ConstructorParameters<typeof RigTeardownOrchestrator>[0], "rigRepo" | "rigRecords"> & { rigRecords: CheckedRigRecords };

/** Guard the SQLite records used for a rig's atomic edge writes. */
export function composeRigEdgeService(deps: EdgeDeps): RigEdgeService {
  if (!deps.rigRecords.sharesConnectionWith(deps.db)) throw new Error("RigEdgeService: rigRecords must share the same db handle");
  return new RigEdgeService(deps);
}

/** Guard each collaborator in its original refusal order. */
export function composeRigLifecycleService(rig: ComposedRigRepository, deps: LifecycleDeps): RigLifecycleService {
  if (!rig.connection.sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: rigRepo must share the same db handle");
  if (deps.sessionRecords && !deps.sessionRecords.sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: sessionRecords must share the same db handle");
  if (!deps.discoveryRepo.sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: discoveryRepo must share the same db handle");
  if (deps.db !== deps.eventBus.db) throw new Error("RigLifecycleService: eventBus must share the same db handle");
  if (deps.db !== deps.queueRepo.db) throw new Error("RigLifecycleService: queueRepo must share the same db handle");
  if (!deps.queueRepo.itemReads.sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: Queue items must share the same db handle");
  if (!deps.rigRecords.sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: rigRecords must share the same db handle");
  return new RigLifecycleService({ ...deps, rigRepo: rig.repository, host: deps.host, sessionRecords: deps.sessionRecords, rigDirectory: deps.rigDirectory });
}

/** Guard teardown's collaborators before starting the service. */
export function composeRigTeardownOrchestrator(rig: ComposedRigRepository, deps: TeardownDeps): RigTeardownOrchestrator {
  if (!rig.connection.sharesConnectionWith(deps.db)) throw new Error("RigTeardownOrchestrator: rigRepo must share the same db handle");
  if (deps.sessionRecords && !deps.sessionRecords.sharesConnectionWith(deps.db)) throw new Error("RigTeardownOrchestrator: sessionRecords must share the same db handle");
  if (deps.db !== deps.eventBus.db) throw new Error("RigTeardownOrchestrator: eventBus must share the same db handle");
  if (!deps.snapshotCapture.sharesConnectionWith(deps.db)) throw new Error("RigTeardownOrchestrator: snapshotCapture must share the same db handle");
  if (!deps.rigRecords.sharesConnectionWith(deps.db)) throw new Error("RigTeardownOrchestrator: rigRecords must share the same db handle");
  return new RigTeardownOrchestrator({ ...deps, rigRepo: rig.repository, sessionRecords: deps.sessionRecords });
}
