import { PodRigInstantiator as ProductionPodRigInstantiator } from "../../src/domain/rigspec-instantiator.js";
import { SqliteProjectionManifest } from "../../src/adapters/sqlite-projection-manifest.js";
import type { ProjectionManifest } from "../../src/domain/projection-manifest-store.js";

type ProductionDeps = ConstructorParameters<typeof ProductionPodRigInstantiator>[0];
/** Supply the same-connection manifest to fixtures that predate this port. */
export class PodRigInstantiator extends ProductionPodRigInstantiator {
  constructor(deps: Omit<ProductionDeps, "projectionManifest"> & { projectionManifest?: ProjectionManifest }) {
    super({ ...deps, projectionManifest: deps.projectionManifest ?? new SqliteProjectionManifest(deps.db) });
  }
}
