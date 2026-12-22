import { composePodRigInstantiator, type ComposedPodRigInstantiator } from "../../src/adapters/sqlite-running-name-composition.js";
import { SqliteProjectionManifest } from "../../src/adapters/sqlite-projection-manifest.js";
import { composeReconciler } from "../../src/adapters/sqlite-reconciler-records.js";
import type { ProjectionManifest } from "../../src/domain/projection-manifest-store.js";
import type { ArchivedRigReconciler } from "../../src/domain/rig-record-lifecycle.js";

export { PodRigInstantiator } from "../../src/domain/rigspec-instantiator.js";
type CompositionDeps = Parameters<typeof composePodRigInstantiator>[0];
/**
 * The production composition owns connection checks and per-connection import reservations. Without an archivedRigReconciler the helper
 * builds one over the same deps, as startup.ts builds the root's (workspaces-7qaq): a replaced generation's archive is completed by it.
 */
export function podRigInstantiatorOverSqlite(deps: Omit<CompositionDeps, "projectionManifest" | "archivedRigReconciler"> & { projectionManifest?: ProjectionManifest; archivedRigReconciler?: ArchivedRigReconciler }): ComposedPodRigInstantiator {
  const tmuxAdapter = deps.tmuxAdapter;
  const archivedRigReconciler: ArchivedRigReconciler = deps.archivedRigReconciler ?? { reconcile: (rigId) => {
    // A generation is replaced only when the adapter can probe; without one this throws, and the swap counts it as a failed best-effort reconcile.
    if (!tmuxAdapter) throw new Error("podRigInstantiatorOverSqlite: archived-rig reconcile needs a tmuxAdapter");
    return composeReconciler(deps.db, { sessionRecords: deps.sessionRecords, eventBus: deps.eventBus, tmuxAdapter }).reconcileArchivedRigs(rigId);
  } };
  return composePodRigInstantiator({ ...deps, archivedRigReconciler, projectionManifest: deps.projectionManifest ?? new SqliteProjectionManifest(deps.db) });
}
