import { SessionReconciler } from "../domain/session-reconciler.js";
import type { ComposedRigRepository } from "./compose-rig-repository.js";
import type { SqliteSessionReconcilerStorage } from "./sqlite-session-reconciler-storage.js";
import { sqliteConnectionForEventBus } from "./sqlite-rig-event-log.js";

type SessionReconcilerEdgeDeps = Omit<ConstructorParameters<typeof SessionReconciler>[0], "rigRepo" | "storage"> & {
  storage: SqliteSessionReconcilerStorage;
};

/** Guard each reconciler collaborator in its original refusal order at the SQLite composition edge. */
export function composeSessionReconciler(rig: ComposedRigRepository, deps: SessionReconcilerEdgeDeps): SessionReconciler {
  if (!deps.storage.isConnectionSharedBy(rig.connection)) throw new Error("SessionReconciler: rigRepo must share the same db handle");
  if (!deps.storage.isConnectionSharedBy(deps.sessionNames)) throw new Error("SessionReconciler: sessionNames must share the same db handle");
  if (!deps.storage.isConnectionSharedBy(deps.sessionRecords)) throw new Error("SessionReconciler: sessionRecords must share the same db handle");
  if (!deps.storage.isConnectionSharedBy(sqliteConnectionForEventBus(deps.eventBus))) throw new Error("SessionReconciler: eventBus must share the same db handle");
  if (!deps.storage.isConnectionSharedBy(deps.seatWriter)) throw new Error("SessionReconciler: seatWriter must share the same db handle");
  return new SessionReconciler({ ...deps, rigRepo: rig.repository, host: deps.host });
}
