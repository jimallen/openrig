import type { ComposedRigRepository } from "./compose-rig-repository.js";
import { composeStartupOrchestrator, type ComposedNodeLauncher } from "./sqlite-lifecycle-a-composition.js";
import nodeFs from "node:fs";
import type Database from "better-sqlite3";
import { guardedReadOpsFrom } from "./node-guarded-read-ops.js";
import { nodeMonotonicClock } from "./node-monotonic-clock.js";
import { nodeGeneratedFileHygieneFiles } from "./node-generated-file-hygiene-files.js";
import { assertSqliteOutboxPortsShare } from "./sqlite-outbox-ports.js";
import { RestoreOrchestrator, type RestoreOrchestratorDeps } from "../domain/restore-orchestrator.js";
import { SqliteSeatRotationStore, rebindAndVerifyPaneIdentityOverSqlite } from "./sqlite-seat-attention-reconciler.js";
import { readSeatMcpServers } from "./sqlite-seat-mcp-servers.js";
import { writeStartupContext } from "./sqlite-startup-context.js";
import { SqliteSeatInventoryFacts } from "./sqlite-seat-inventory-facts.js";
import { SqliteSeatReader } from "./sqlite-seat-reader.js";
import { SqliteSeatStartupRecords } from "./sqlite-seat-startup-records.js";
import { sqliteConnectionForEventBus } from "./sqlite-rig-event-log.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";
import type { SeatHistory } from "../domain/seat-messaging/seat-history-port.js";

type BoundPorts = "startupLaunch" | "startupContext" | "paneIdentity" | "seatMcpSelection" | "restoreSeatFacts" | "restoreStartupContext" | "restoreFiles" | "monotonicClock";
export interface RestoreCompositionDeps extends Omit<RestoreOrchestratorDeps, BoundPorts | "rigRepo" | "nodeLauncher"> {
  clock: import("../domain/time-values.js").Clock;
  db: Database.Database;
  composedRigRepo: ComposedRigRepository;
  nodeLauncher: ComposedNodeLauncher;
  seatHistory: SeatHistory;
  seatInventoryFacts: import("../domain/seat/seat-inventory-facts.js").SeatInventoryFacts;
  personaLaunchWriter?: import("../domain/persona-release-drift.js").PersonaLaunchWriter;
  personaDeliveryEvidence?: import("../domain/persona-release-drift.js").PersonaDeliveryEvidence;
  outboxPorts: import("../domain/outbox-ports.js").OutboxPorts;
  startupSleep?: (ms: number) => Promise<void>;
  settings?: import("../domain/user-settings/settings-store.js").SettingsReader;
  launchLines?: import("../domain/launch-line-observation.js").LaunchLineObservation;
  activityStore?: import("../domain/agent-activity-store.js").SeatActivityReadPort;
}

/** Connection identity is a composition fact, not a property of the domain service. */
export interface ComposedRestore {
  readonly orchestrator: RestoreOrchestrator;
  sharesConnectionWith(handle: unknown): boolean;
}

/** Bind restore's aggregate ports and its startup/pane adapters to one checked connection. */
export function composeRestoreOrchestrator(deps: RestoreCompositionDeps): ComposedRestore {
  const { db } = deps;
  const rigRepo = deps.composedRigRepo.repository;
  if (!sqliteConnectionOf(deps.seatEffortReads).sharesConnectionWith(db)) throw new Error("RestoreOrchestrator: seatEffortReads must share the same db handle");
  if (deps.personaLaunchWriter && !sqliteConnectionOf(deps.personaLaunchWriter).sharesConnectionWith(db)) throw new Error("RestoreOrchestrator: personaLaunchWriter must share the same db handle");
  if (!deps.composedRigRepo.connection.sharesConnectionWith(db)) throw new Error("RestoreOrchestrator: rigRepo must share the same db handle");
  if (!sqliteConnectionOf(deps.nativePermissions.permissionRecords).sharesConnectionWith(db)) throw new Error("RestoreOrchestrator: nativePermissions must share the same db handle");
  if (!sqliteConnectionOf(deps.sessionRecords).sharesConnectionWith(db)) throw new Error("RestoreOrchestrator: sessionRecords must share the same db handle");
  if (!sqliteConnectionOf(deps.seatWriter).sharesConnectionWith(db)) throw new Error("RestoreOrchestrator: seatWriter must share the same db handle");
  if (!sqliteConnectionForEventBus(deps.eventBus).sharesConnectionWith(db)) throw new Error("RestoreOrchestrator: eventBus must share the same db handle");
  if (!sqliteConnectionOf(deps.snapshotRepo).sharesConnectionWith(db)) throw new Error("RestoreOrchestrator: snapshotRepo must share the same db handle");
  if (!sqliteConnectionOf(deps.checkpointStore).sharesConnectionWith(db)) throw new Error("RestoreOrchestrator: checkpointStore must share the same db handle");
  if (!sqliteConnectionOf(deps.snapshotCapture.captureStore).sharesConnectionWith(db)) throw new Error("RestoreOrchestrator: snapshotCapture must share the same db handle");
  if (!deps.nodeLauncher.sharesConnectionWith(db)) throw new Error("RestoreOrchestrator: nodeLauncher must share the same db handle");
  assertSqliteOutboxPortsShare(db, deps.outboxPorts, "RestoreOrchestrator");
  if (!sqliteConnectionOf(deps.launchObservations).sharesConnectionWith(db)) throw new Error("RestoreOrchestrator: launchObservations must share the same db handle");
  const orchestrator = new RestoreOrchestrator({
    clock: deps.clock,
    seatEffortReads: deps.seatEffortReads, notifyHeldSeats: deps.notifyHeldSeats, workspaceRepository: deps.workspaceRepository,
    launchObservations: deps.launchObservations, nativePermissions: deps.nativePermissions, continuityStates: deps.continuityStates,
    startupStore: deps.startupStore, rigRepo: rigRepo, sessionRecords: deps.sessionRecords, seatWriter: deps.seatWriter,
    eventBus: deps.eventBus, snapshotRepo: deps.snapshotRepo, snapshotCapture: deps.snapshotCapture, checkpointStore: deps.checkpointStore,
    nodeLauncher: deps.nodeLauncher, tmuxAdapter: deps.tmuxAdapter, claudeResume: deps.claudeResume, codexResume: deps.codexResume,
    piResume: deps.piResume, agyResume: deps.agyResume, seatLeases: deps.seatLeases, transcriptStore: deps.transcriptStore,
    serviceOrchestrator: deps.serviceOrchestrator, listProcesses: deps.listProcesses, seatStartupSource: deps.seatStartupSource,
    piIdentityReader: deps.piIdentityReader, seatHomeAgentsPath: deps.seatHomeAgentsPath, seatHomeFs: deps.seatHomeFs,
    host: deps.host,
    startupLaunch: { start: async (input) => {
      const startup = composeStartupOrchestrator(deps.composedRigRepo, { clock: deps.clock, monotonicClock: nodeMonotonicClock, launchObservations: deps.launchObservations, seatInventoryFacts: deps.seatInventoryFacts,
        seatWriter: deps.seatWriter, guardedRead: guardedReadOpsFrom(nodeFs), readinessSettings: deps.settings, db,
        nativePermissions: deps.nativePermissions, readinessWarning: (message) => { process.stderr.write(message); }, sessionRecords: deps.sessionRecords, eventBus: deps.eventBus,
        tmuxAdapter: deps.tmuxAdapter, host: deps.host, launchLines: deps.launchLines,
        personaLaunchWriter: deps.personaLaunchWriter, personaDeliveryEvidence: deps.personaDeliveryEvidence,
        outboxPorts: deps.outboxPorts, ...(deps.startupSleep ? { sleep: deps.startupSleep } : {}),
        ...(deps.listProcesses ? { listProcesses: deps.listProcesses } : {}),
        ...(deps.activityStore ? { activityStore: deps.activityStore } : {}), seatHistory: deps.seatHistory });
      return startup.startNode(input);
    } },
    startupContext: { record: (input) => { writeStartupContext(db, input); } },
    paneIdentity: { rebindAndVerify: (input) => rebindAndVerifyPaneIdentityOverSqlite({ ...input, rotationStore: new SqliteSeatRotationStore(db) }) },
    seatMcpSelection: { selection: (node) => readSeatMcpServers(db, node) },
    restoreSeatFacts: new SqliteSeatInventoryFacts(db, new SqliteSeatReader(db)),
    restoreStartupContext: new SqliteSeatStartupRecords(db),
    restoreFiles: {
      exists: (p) => nodeFs.existsSync(p),
      readFile: (p) => nodeFs.readFileSync(p, "utf-8"),
      writeFile: (p, content) => { nodeFs.writeFileSync(p, content, "utf-8"); },
      mkdirp: (p) => nodeFs.mkdirSync(p, { recursive: true }),
      guardedRead: guardedReadOpsFrom(nodeFs),
      hygieneFiles: nodeGeneratedFileHygieneFiles,
    },
    monotonicClock: nodeMonotonicClock,
  });
  return Object.freeze({ orchestrator, sharesConnectionWith: (handle: unknown) => handle === db });
}
