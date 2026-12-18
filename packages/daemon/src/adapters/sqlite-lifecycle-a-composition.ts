import { nodeMonotonicClock } from "./node-monotonic-clock.js";
import { nodeSleep } from "./node-timer.js";
import type Database from "better-sqlite3";
import { NodeLauncher } from "../domain/node-launcher.js";
import type { OutboxPorts } from "../domain/outbox-ports.js";
import type { PersonaLaunchWriter } from "../domain/persona-release-drift.js";
import type { RuntimePaneComposerParsers } from "../domain/runtime-adapter.js";
import type { SeatHistory } from "../domain/seat-messaging/seat-history-port.js";
import type { SeatInventoryFacts } from "../domain/seat/seat-inventory-facts.js";
import type { SeatWriter } from "../domain/seat/seat-writer.js";
import type { SessionRecords } from "../domain/session-records.js";
import type { SessionRegistry } from "../domain/session-registry.js";
import type { SessionTransport } from "../domain/session-transport.js";
import { StartupOrchestrator } from "../domain/startup-orchestrator.js";
import type { ComposedRigRepository } from "./compose-rig-repository.js";
import { nodeCodexSeatHomeFs } from "./node-codex-seat-home-fs.js";
import { nodeCwdFs } from "./node-cwd-fs.js";
import { nodeProjectRigFiles } from "./node-project-rig-files.js";
import { SqliteNodeLauncherStorage } from "./sqlite-node-launcher-storage.js";
import { composeSessionTransport } from "./sqlite-session-transport-composition.js";
import { SqliteStartupContextWriter } from "./sqlite-startup-context.js";
import { SqliteStartupFailureRecorder } from "./sqlite-startup-failure-recorder.js";
import { sqliteConnectionForEventBus } from "./sqlite-rig-event-log.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";
import { systemClock } from "./system-clock.js";

type NodeLauncherDomainDeps = ConstructorParameters<typeof NodeLauncher>[0];
type StartupOrchestratorDomainDeps = ConstructorParameters<typeof StartupOrchestrator>[0];

type NodeLauncherDeps = Omit<NodeLauncherDomainDeps, "rigRepo" | "storage" | "codexSeatHomeFs" | "cwdFs" | "projectRigFiles" | "clock"> & {
  db: Database.Database;
  sessionRegistry: SessionRegistry;
  sessionRecords: SessionRecords;
  seatWriter: SeatWriter;
  personaLaunchWriter?: PersonaLaunchWriter;
  codexSeatHomeFs?: NodeLauncherDomainDeps["codexSeatHomeFs"];
  cwdFs?: NodeLauncherDomainDeps["cwdFs"];
  projectRigFiles?: NodeLauncherDomainDeps["projectRigFiles"];
  clock?: NodeLauncherDomainDeps["clock"];
};
export interface StartupOrchestratorDeps extends Omit<StartupOrchestratorDomainDeps, "rigRepo" | "startupContext" | "sessionTransport" | "startupFailureRecorder" | "sleep"> {
  db: Database.Database;
  startupContext?: StartupOrchestratorDomainDeps["startupContext"];
  sleep?: StartupOrchestratorDomainDeps["sleep"] | undefined;
  seatHistory: SeatHistory;
  seatInventoryFacts: SeatInventoryFacts;
  seatWriter: SeatWriter;
  outboxPorts: OutboxPorts;
  paneComposerParsers?: RuntimePaneComposerParsers;
  sessionTransport?: SessionTransport;
}

/** Connection identity belongs to the composition edge, not the domain service (workspaces-pocg.9.58). */
export type ComposedNodeLauncher = NodeLauncher & {
  sharesConnectionWith(handle: unknown): boolean;
};

/** Bind a launcher to the repository used by its SQLite transaction, enforcing all 5 same-connection guards in refusal order. */
export function composeNodeLauncher(rig: ComposedRigRepository, deps: NodeLauncherDeps): ComposedNodeLauncher {
  const { db, sessionRegistry, sessionRecords, seatWriter, personaLaunchWriter, codexSeatHomeFs, cwdFs, projectRigFiles, clock, ...domainDeps } = deps;
  if (personaLaunchWriter && !sqliteConnectionOf(personaLaunchWriter).sharesConnectionWith(db)) throw new Error("NodeLauncher: personaLaunchWriter must share the same db handle");
  if (!rig.connection.sharesConnectionWith(db)) throw new Error("NodeLauncher: rigRepo must share the same db handle");
  if (!sqliteConnectionOf(sessionRegistry.sessionRecords).sharesConnectionWith(db)) throw new Error("NodeLauncher: sessionRegistry must share the same db handle");
  if (!sqliteConnectionForEventBus(deps.eventBus).sharesConnectionWith(db)) throw new Error("NodeLauncher: eventBus must share the same db handle");
  if (!sqliteConnectionOf(seatWriter).sharesConnectionWith(db)) throw new Error("NodeLauncher: seatWriter must share the same db handle");
  const storage = new SqliteNodeLauncherStorage(db, {
    sessionRecords,
    launchGenerations: deps.launchGenerations,
    seatWriter,
    personaLaunchWriter,
  });
  return Object.assign(
    new NodeLauncher({ ...domainDeps, rigRepo: rig.repository, storage, codexSeatHomeFs: codexSeatHomeFs ?? nodeCodexSeatHomeFs, cwdFs: cwdFs ?? nodeCwdFs, projectRigFiles: projectRigFiles ?? nodeProjectRigFiles, host: deps.host, workspaceRepository: deps.workspaceRepository, codexConfigWritePolicy: deps.codexConfigWritePolicy, launchGenerations: deps.launchGenerations, claudeHomeRead: deps.claudeHomeRead, clock: clock ?? systemClock }),
    {
      sharesConnectionWith(handle: unknown): boolean {
        return handle === db;
      },
    },
  );
}

/** Bind a startup to the repository used by its SQLite transaction. */
export function composeStartupOrchestrator(rig: ComposedRigRepository, deps: StartupOrchestratorDeps): StartupOrchestrator {
  const { db, startupContext, sessionTransport, ...domainDeps } = deps;
  if (deps.personaLaunchWriter && !sqliteConnectionOf(deps.personaLaunchWriter).sharesConnectionWith(db)) throw new Error("StartupOrchestrator: personaLaunchWriter must share the same db handle");
  if (!sqliteConnectionOf(deps.sessionRecords).sharesConnectionWith(db)) throw new Error("StartupOrchestrator: sessionRecords must share the same db handle");
  if (!sqliteConnectionForEventBus(deps.eventBus).sharesConnectionWith(db)) throw new Error("StartupOrchestrator: eventBus must share the same db handle");
  if (!sqliteConnectionOf(deps.nativePermissions.permissionRecords).sharesConnectionWith(db)) throw new Error("StartupOrchestrator: nativePermissions must share the same db handle");
  if (!rig.connection.sharesConnectionWith(db)) throw new Error("StartupOrchestrator: rigRepo must share the same db handle");
  if (!sqliteConnectionOf(deps.seatWriter).sharesConnectionWith(db)) throw new Error("StartupOrchestrator: seatWriter must share the same db handle");
  const resolvedStartupContext = startupContext ?? new SqliteStartupContextWriter(db);
  if (!sqliteConnectionOf(resolvedStartupContext).isConnectionSharedBy(sqliteConnectionOf(deps.launchObservations))) throw new Error("StartupOrchestrator: launchObservations must share the same db handle");
  const resolvedSessionTransport = sessionTransport ?? composeSessionTransport(rig, {
    clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock,
    seatInventoryFacts: deps.seatInventoryFacts,
    seatWriter: deps.seatWriter,
    outboxPorts: deps.outboxPorts,
    sessionRecords: deps.sessionRecords,
    tmuxAdapter: deps.tmuxAdapter,
    host: deps.host,
    eventBus: deps.eventBus,
    ...(deps.listProcesses ? { listProcesses: deps.listProcesses } : {}),
    ...(deps.paneComposerParsers ? { paneComposerParsers: deps.paneComposerParsers } : {}),
    seatHistory: deps.seatHistory,
  });
  return new StartupOrchestrator({ ...domainDeps, rigRepo: rig.repository, startupContext: resolvedStartupContext, startupFailureRecorder: new SqliteStartupFailureRecorder(db, deps.seatWriter, deps.eventBus), sessionTransport: resolvedSessionTransport, host: deps.host, listProcesses: deps.listProcesses, nativePermissions: deps.nativePermissions, sleep: deps.sleep ?? nodeSleep });
}
