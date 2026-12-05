import { composePodRigInstantiator } from "../../src/adapters/sqlite-running-name-composition.js";
import { SqliteProjectionManifest } from "../../src/adapters/sqlite-projection-manifest.js";
import type { ProjectionManifest } from "../../src/domain/projection-manifest-store.js";

export { PodRigInstantiator } from "../../src/domain/rigspec-instantiator.js";
type CompositionDeps = Parameters<typeof composePodRigInstantiator>[0];
/** The production composition owns connection checks and per-connection import reservations. */
export function podRigInstantiatorOverSqlite(deps: Omit<CompositionDeps, "projectionManifest"> & { projectionManifest?: ProjectionManifest }) {
  return composePodRigInstantiator({ ...deps, projectionManifest: deps.projectionManifest ?? new SqliteProjectionManifest(deps.db) });
}
