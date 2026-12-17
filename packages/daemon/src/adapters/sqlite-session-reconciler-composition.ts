import { SessionReconciler } from "../domain/session-reconciler.js";
import type { ComposedRigRepository } from "./compose-rig-repository.js";
import type { SqliteSessionReconcilerStorage } from "./sqlite-session-reconciler-storage.js";
import { sqliteConnectionForEventBus } from "./sqlite-rig-event-log.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";
import { systemClock } from "./system-clock.js";

type SessionReconcilerDomainDeps = ConstructorParameters<typeof SessionReconciler>[0];
type SessionReconcilerEdgeDeps = Omit<SessionReconcilerDomainDeps, "rigRepo" | "storage" | "clock"> & {
  storage: SqliteSessionReconcilerStorage;
  clock?: SessionReconcilerDomainDeps["clock"];
};

/** Guard each reconciler collaborator in its original refusal order at the SQLite composition edge. */
export function composeSessionReconciler(rig: ComposedRigRepository, deps: SessionReconcilerEdgeDeps): SessionReconciler {
  const storageConn = sqliteConnectionOf(deps.storage);
  if (!storageConn.isConnectionSharedBy(rig.connection)) throw new Error("SessionReconciler: rigRepo must share the same db handle");
  if (!storageConn.isConnectionSharedBy(sqliteConnectionOf(deps.sessionNames))) throw new Error("SessionReconciler: sessionNames must share the same db handle");
  if (!storageConn.isConnectionSharedBy(sqliteConnectionOf(deps.sessionRecords))) throw new Error("SessionReconciler: sessionRecords must share the same db handle");
  if (!storageConn.isConnectionSharedBy(sqliteConnectionForEventBus(deps.eventBus))) throw new Error("SessionReconciler: eventBus must share the same db handle");
  if (!storageConn.isConnectionSharedBy(sqliteConnectionOf(deps.seatWriter))) throw new Error("SessionReconciler: seatWriter must share the same db handle");
  return new SessionReconciler({ ...deps, rigRepo: rig.repository, host: deps.host, clock: deps.clock ?? systemClock });
}
