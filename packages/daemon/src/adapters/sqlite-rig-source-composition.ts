import type { EventBus } from "../domain/event-bus.js";
import { broadcastOver } from "../domain/rig-record-lifecycle.js";
import { RigSpecSourceService } from "../domain/rig-spec-source-service.js";
import type { RigRecords } from "../domain/rig-records.js";
import type { ComposedRigRepository } from "./compose-rig-repository.js";
import { sqliteConnectionForEventBus } from "./sqlite-rig-event-log.js";

type CheckedRigRecords = RigRecords & { sharesConnectionWith(handle: unknown): boolean };
type SourceDeps = Omit<ConstructorParameters<typeof RigSpecSourceService>[0], "rigRepo" | "rigRecords" | "broadcast"> & {
  eventBus: EventBus;
  rigRecords?: CheckedRigRecords | undefined;
};

/** Bind a rig's spec-source service to the repository and collaborators on one connection. */
export function composeRigSpecSourceService(rig: ComposedRigRepository, deps: SourceDeps): RigSpecSourceService {
  if (!rig.connection.isConnectionSharedBy(sqliteConnectionForEventBus(deps.eventBus))) throw new Error("RigSpecSourceService: eventBus must share the rig repository's db handle");
  if (deps.rigRecords && !rig.connection.isConnectionSharedBy(deps.rigRecords)) throw new Error("RigSpecSourceService: rigRecords must share the rig repository's db handle");
  const { eventBus, ...rest } = deps;
  return new RigSpecSourceService({ ...rest, broadcast: broadcastOver(eventBus), rigRepo: rig.repository });
}
