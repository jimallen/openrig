// SQLite binding of SeatLifecycleService's outbound ports (workspaces-pocg.9.25b1, b2): the seat reader over this connection, and the lifecycle
// helpers that still take a raw database, bound to the same one. The factory holds the service's same-connection guards (b5j3 PR5): each
// collaborator the service writes beside these ports must be on this store, refused at construction with the service's own error text.
import type Database from "better-sqlite3";
import { SeatLifecycleStore, type SeatLifecyclePorts } from "../domain/seat-lifecycle-ports.js";
import type { ComposedRigRepository } from "./compose-rig-repository.js";
import type { SessionRecords } from "../domain/session-records.js";
import type { EventBus } from "../domain/event-bus.js";
import type { SeatWriter } from "../domain/seat/seat-writer.js";
import { SqliteSeatRotationStore, rebindAndVerifyPaneIdentityOverSqlite } from "./sqlite-seat-attention-reconciler.js";
import { writeStartupContext } from "./sqlite-startup-context.js";
import { CodexInPlaceRestart } from "../domain/seat-restart-in-place.js";
import { UNAVAILABLE_HOME_RESOLVER } from "../domain/codex-thread-id.js";
import { createSqliteInPlaceRestartStore, defaultInPlaceRestartIo } from "./node-in-place-restart-io.js";
import { SqliteSeatReader } from "./sqlite-seat-reader.js";
import { SqlitePersonaLaunchWriter } from "./sqlite-persona-launch-writer.js";
import { sqliteConnectionForEventBus } from "./sqlite-rig-event-log.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";

/** The adapter owns the one lifecycle store and validates its collaborators before exposing it. */
export function sqliteSeatLifecycleStore(db: Database.Database, deps: {
  composedRigRepo: ComposedRigRepository; sessionRecords: SessionRecords; eventBus: EventBus; seatWriter: SeatWriter;
  activityStore?: import("../domain/agent-activity-store.js").SeatActivityReadPort;
}): SeatLifecycleStore {
  if (!deps.composedRigRepo.connection.sharesConnectionWith(db)) throw new Error("SeatLifecycleService: rigRepo must share the same db handle");
  if (!sqliteConnectionOf(deps.sessionRecords).sharesConnectionWith(db)) throw new Error("SeatLifecycleService: sessionRecords must share the same db handle");
  if (!sqliteConnectionForEventBus(deps.eventBus).sharesConnectionWith(db)) throw new Error("SeatLifecycleService: eventBus must share the same db handle");
  if (!sqliteConnectionOf(deps.seatWriter).sharesConnectionWith(db)) throw new Error("SeatLifecycleService: seatWriter must share the same db handle");
  class CheckedLifecycleStore extends SeatLifecycleStore {
    readonly rigRepo = deps.composedRigRepo.repository;
    readonly sessionRecords = deps.sessionRecords;
    readonly eventBus = deps.eventBus;
    readonly seatWriter = deps.seatWriter;
    readonly ports: SeatLifecyclePorts = {
      seats: new SqliteSeatReader(db),
      paneIdentity: { rebindAndVerify: (input) => rebindAndVerifyPaneIdentityOverSqlite({ ...input, rotationStore: new SqliteSeatRotationStore(db) }) },
      inPlaceRestart: {
        defaultIo: defaultInPlaceRestartIo,
        restarter: (restartDeps) => new CodexInPlaceRestart({
          ...restartDeps,
          activityStore: restartDeps.activityStore ?? deps.activityStore,
          store: createSqliteInPlaceRestartStore(db),
          baseIo: defaultInPlaceRestartIo(restartDeps.host, restartDeps.resolveHomeDirByPid ?? UNAVAILABLE_HOME_RESOLVER),
          personaLaunchWriter: new SqlitePersonaLaunchWriter(db),
          listProcesses: restartDeps.listProcesses,
          resolveHomeDirByPid: restartDeps.resolveHomeDirByPid,
        }),
      },
      startupContext: { record: (input) => { writeStartupContext(db, {
        nodeId: input.nodeId,
        entries: input.entries,
        resolvedStartupFiles: input.resolvedStartupFiles,
        startupActions: input.startupActions,
        runtime: input.runtime,
        ...(input.provenance ? { provenance: input.provenance } : {}),
      }); } },
    };
  }
  const store = new CheckedLifecycleStore();
  Object.freeze(store);
  return store;
}
