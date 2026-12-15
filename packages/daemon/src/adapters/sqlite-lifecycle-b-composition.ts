import { seatWriteAllowsEvent } from "../domain/seat/seat-writer.js";
import type Database from "better-sqlite3";
import type { DiscoveryRepository } from "../domain/discovery-repository.js";
import { RigEdgeService } from "../domain/rig-edge-service.js";
import {
  RigLifecycleService,
  type RigLifecycleStorage,
  type SessionDetachCommit,
} from "../domain/rig-lifecycle-service.js";
import { RigTeardownOrchestrator } from "../domain/rig-teardown.js";
import type { RigRecords } from "../domain/rig-records.js";
import { UNAVAILABLE_SESSION_RECORDS, type SessionRecords } from "../domain/session-records.js";
import type { PersistedEvent } from "../domain/rig-event-types.js";
import type { ComposedRigRepository } from "./compose-rig-repository.js";
import type { ComposedQueueRepository } from "./sqlite-queue-ports.js";
import { heldMessageIdsFor, openMessageIdsFor } from "./sqlite-message-queries.js";
import { appendEventInTransaction, sqliteConnectionForEventBus } from "./sqlite-rig-event-log.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";
import { SqliteRigTeardownStorage, nodeRigTeardownFiles } from "./sqlite-rig-teardown.js";
import { deleteSeatBindingRow } from "./sqlite-seat-binding.js";
import { SessionRegistry } from "../domain/session-registry.js";
import { SqliteSeatWriter } from "./sqlite-seat-writer.js";
import { seatOfNode } from "./sqlite-seat-reader.js";

type CheckedRigRecords = RigRecords & { sharesConnectionWith(handle: unknown): boolean };
type EdgeDeps = Omit<ConstructorParameters<typeof RigEdgeService>[0], "rigRecords"> & {
  db: Database.Database;
  rigRecords: CheckedRigRecords;
};
type LifecycleDeps = Omit<ConstructorParameters<typeof RigLifecycleService>[0], "storage" | "rigRepo" | "rigRecords" | "queueRepo"> & {
  db: Database.Database;
  discoveryRepo: DiscoveryRepository;
  rigRecords: CheckedRigRecords;
  queueRepo: ComposedQueueRepository;
};
type TeardownDeps = Omit<ConstructorParameters<typeof RigTeardownOrchestrator>[0], "storage" | "files" | "rigRepo" | "rigRecords"> & {
  db: Database.Database;
  rigRecords: CheckedRigRecords;
};

export class SqliteRigLifecycleStorage implements RigLifecycleStorage {
  private readonly db: Database.Database;
  private readonly seatWriter: SqliteSeatWriter;
  private readonly discoveryRepo: DiscoveryRepository;
  constructor(
    db: Database.Database,
    sessionRecords: SessionRecords,
    discoveryRepo: DiscoveryRepository,
  ) {
    this.db = db;
    this.seatWriter = new SqliteSeatWriter(db, new SessionRegistry(sessionRecords));
    this.discoveryRepo = discoveryRepo;
  }

  commitSessionDetach(input: SessionDetachCommit): PersistedEvent {
    return this.db.transaction(() => {
      const seat = seatOfNode(this.db, input.nodeId);
      if (seat === null || !seatWriteAllowsEvent(this.seatWriter.detachSessionRow(seat, input.sessionId), "change")) {
        throw new Error("Session detach was not committed; no detach event was recorded.");
      }
      if (input.clearBindingAndNodeClaim) {
        deleteSeatBindingRow(this.db, input.nodeId);
        this.discoveryRepo.releaseClaimByNodeId(input.nodeId);
      } else if (input.releaseSessionClaim) {
        this.discoveryRepo.releaseClaimByNodeAndSession(input.nodeId, input.sessionName);
      }
      return appendEventInTransaction(this.db, {
        type: "session.detached",
        rigId: input.rigId,
        nodeId: input.nodeId,
        sessionName: input.sessionName,
      });
    })();
  }

  openMessageIdsFor(seats: readonly string[]): string[] {
    return openMessageIdsFor(this.db, seats);
  }

  heldMessageIdsFor(seats: readonly string[]): string[] {
    return heldMessageIdsFor(this.db, seats);
  }
}

/** Guard the SQLite records used for a rig's atomic edge writes. */
export function composeRigEdgeService(deps: EdgeDeps): RigEdgeService {
  if (!deps.rigRecords.sharesConnectionWith(deps.db)) throw new Error("RigEdgeService: rigRecords must share the same db handle");
  return new RigEdgeService({ rigRepo: deps.rigRepo, eventBus: deps.eventBus, rigRecords: deps.rigRecords });
}

/** Guard each collaborator in its original refusal order. */
export function composeRigLifecycleService(rig: ComposedRigRepository, deps: LifecycleDeps): RigLifecycleService {
  if (!rig.connection.sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: rigRepo must share the same db handle");
  if (deps.sessionRecords && !sqliteConnectionOf(deps.sessionRecords).sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: sessionRecords must share the same db handle");
  if (!sqliteConnectionOf(deps.discoveryRepo).sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: discoveryRepo must share the same db handle");
  if (!sqliteConnectionForEventBus(deps.eventBus).sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: eventBus must share the same db handle");
  if (!deps.queueRepo.sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: queueRepo must share the same db handle");
  if (!sqliteConnectionOf(deps.queueRepo.itemReads).sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: Queue items must share the same db handle");
  if (!deps.rigRecords.sharesConnectionWith(deps.db)) throw new Error("RigLifecycleService: rigRecords must share the same db handle");
  const { db, discoveryRepo, ...rest } = deps;
  const storage = new SqliteRigLifecycleStorage(db, deps.sessionRecords ?? UNAVAILABLE_SESSION_RECORDS, discoveryRepo);
  return new RigLifecycleService({ ...rest, rigRepo: rig.repository, host: deps.host, sessionRecords: deps.sessionRecords, rigDirectory: deps.rigDirectory, storage });
}

/** Guard teardown's collaborators before starting the service. */
export function composeRigTeardownOrchestrator(rig: ComposedRigRepository, deps: TeardownDeps): RigTeardownOrchestrator {
  if (!rig.connection.sharesConnectionWith(deps.db)) throw new Error("RigTeardownOrchestrator: rigRepo must share the same db handle");
  if (deps.sessionRecords && !sqliteConnectionOf(deps.sessionRecords).sharesConnectionWith(deps.db)) throw new Error("RigTeardownOrchestrator: sessionRecords must share the same db handle");
  if (!sqliteConnectionForEventBus(deps.eventBus).sharesConnectionWith(deps.db)) throw new Error("RigTeardownOrchestrator: eventBus must share the same db handle");
  if (!sqliteConnectionOf(deps.snapshotCapture.captureStore).sharesConnectionWith(deps.db)) throw new Error("RigTeardownOrchestrator: snapshotCapture must share the same db handle");
  if (!deps.rigRecords.sharesConnectionWith(deps.db)) throw new Error("RigTeardownOrchestrator: rigRecords must share the same db handle");
  const { db, ...rest } = deps;
  return new RigTeardownOrchestrator({ ...rest, rigRepo: rig.repository, sessionRecords: deps.sessionRecords, storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles });
}
