import { RigSpecSourceService } from "../domain/rig-spec-source-service.js";
import type { RigRecords } from "../domain/rig-records.js";
import type { ComposedRigRepository } from "./compose-rig-repository.js";

type CheckedRigRecords = RigRecords & { sharesConnectionWith(handle: unknown): boolean };
type SourceDeps = Omit<ConstructorParameters<typeof RigSpecSourceService>[0], "rigRepo" | "rigRecords"> & {
  rigRecords?: CheckedRigRecords | undefined;
};

/** Bind a rig's spec-source service to the repository and collaborators on one connection. */
export function composeRigSpecSourceService(rig: ComposedRigRepository, deps: SourceDeps): RigSpecSourceService {
  if (!rig.connection.isConnectionSharedBy(deps.broadcast)) throw new Error("RigSpecSourceService: eventBus must share the rig repository's db handle");
  if (deps.rigRecords && !rig.connection.isConnectionSharedBy(deps.rigRecords)) throw new Error("RigSpecSourceService: rigRecords must share the rig repository's db handle");
  return new RigSpecSourceService({ ...deps, rigRepo: rig.repository });
}
