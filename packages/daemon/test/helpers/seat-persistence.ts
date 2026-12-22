import type Database from "better-sqlite3";
import { composeRigRepository, type ComposedRigRepository } from "../../src/adapters/compose-rig-repository.js";
import type { RigRepository } from "../../src/domain/rig-repository.js";
import { sqliteSeatHandoverPersistence } from "../../src/adapters/sqlite-seat-handover-persistence.js";
import { sqliteSeatLifecycleStore } from "../../src/adapters/sqlite-seat-lifecycle-ports.js";
import { SeatLifecycleStore, type SeatLifecyclePorts } from "../../src/domain/seat-lifecycle-ports.js";
import type { SeatLifecycleDeps } from "../../src/domain/seat-lifecycle-service.js";
import { systemClock } from "../../src/adapters/system-clock.js";
import { readNodeTranscriptTail } from "../../src/adapters/node-seat-effort-reader.js";
import { nodeCwdFs } from "../../src/adapters/node-cwd-fs.js";

type LifecycleCollaborators = Omit<Parameters<typeof sqliteSeatLifecycleStore>[1], "composedRigRepo"> & { rigRepo: RigRepository };

/** Compose the seat persistence adapters from the test's connection. */
export function seatPersistence(db: Database.Database, rig: ComposedRigRepository = composeRigRepository(db)): {
  seatHandoverPersistence: ReturnType<typeof sqliteSeatHandoverPersistence>;
  seatLifecycleStoreFor: (deps: LifecycleCollaborators) => SeatLifecycleStore;
} {
  return { seatHandoverPersistence: sqliteSeatHandoverPersistence(db),
    seatLifecycleStoreFor: (deps: LifecycleCollaborators): SeatLifecycleStore => sqliteSeatLifecycleStore(db, { ...deps, composedRigRepo: rig }) };
}

/** Bind a test service's own collaborators into the checked store. */
export type TestLifecycleDeps = Omit<SeatLifecycleDeps, "store" | "inPlaceRestartDaemonStartedAt" | "clock"> & { clock?: SeatLifecycleDeps["clock"] } & LifecycleCollaborators & {
  inPlaceRestartDaemonStartedAt?: Date;
  seatLifecycleStoreFor: (deps: LifecycleCollaborators) => SeatLifecycleStore;
};
export function testLifecycleDeps<T extends TestLifecycleDeps>(deps: T): T & { store: SeatLifecycleStore; inPlaceRestartDaemonStartedAt: Date; clock: SeatLifecycleDeps["clock"] } {
  return { readTranscriptTail: readNodeTranscriptTail, cwdFs: nodeCwdFs, clock: systemClock, ...deps, store: deps.seatLifecycleStoreFor(deps), inPlaceRestartDaemonStartedAt: deps.inPlaceRestartDaemonStartedAt ?? new Date(Date.now() - process.uptime() * 1000) };
}

/** For refusal fixtures with no store: every persistence operation refuses loudly. */
export function unavailableSeatPersistence() {
  const refuse = (what: string) => (): never => { throw new Error(`seat lifecycle ports are not wired: ${what} was asked of a fixture built without a store`); };
  const seats = new Proxy({}, { get: (_target, name) => refuse(`seats.${String(name)}`) }) as SeatLifecyclePorts["seats"];
  return { seatLifecycleStoreFor: (deps: LifecycleCollaborators): SeatLifecycleStore => {
    class UnavailableLifecycleStore extends SeatLifecycleStore {
      readonly rigRepo = deps.rigRepo;
      readonly sessionRecords = deps.sessionRecords;
      readonly eventBus = deps.eventBus;
      readonly seatWriter = deps.seatWriter;
      readonly ports: SeatLifecyclePorts = { seats, paneIdentity: { rebindAndVerify: refuse("paneIdentity.rebindAndVerify") },
        inPlaceRestart: { restarter: refuse("inPlaceRestart.restarter"), defaultIo: refuse("inPlaceRestart.defaultIo") }, startupContext: { record: refuse("startupContext.record") } };
    }
    return new UnavailableLifecycleStore();
  } };
}
