import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
import { c5WallClock } from "./helpers/c5-real-clocks.js";
import { clockFrom } from "./helpers/clock-from.js";
import { instantOf } from "../src/domain/time-values.js";
import { composeRigEdgeService, composeRigLifecycleService, composeRigTeardownOrchestrator } from "../src/adapters/sqlite-lifecycle-b-composition.js";
import { SqliteSeatRotationStore, composeSeatAttentionReconciler, rebindAndVerifyPaneIdentityOverSqlite } from "../src/adapters/sqlite-seat-attention-reconciler.js";
import { SqliteOperatingPostureRecords } from "../src/adapters/sqlite-operating-posture-records.js";
import { SqliteReviewRecords } from "../src/adapters/sqlite-review-records.js";
import { SqliteSliceIndexes } from "../src/adapters/sqlite-slice-indexes.js";
import { SqliteSliceDetailRigs } from "../src/adapters/sqlite-slice-detail-rigs.js";
import { SqliteWhoamiRecords } from "../src/adapters/sqlite-whoami-records.js";
import { SqliteSessionReconcilerStorage } from "../src/adapters/sqlite-session-reconciler-storage.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { composeNodeLauncher, composeStartupOrchestrator, type ComposedNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { SqliteRigMaterializationStore } from "../src/adapters/sqlite-rig-materialization-store.js";
import { composeRigSpecSourceService } from "../src/adapters/sqlite-rig-source-composition.js";
import { SqliteOperatorResumeTokenStore, composeOperatorResumeTokenService } from "../src/adapters/sqlite-operator-resume-token.js";
import { composeRigSpecExporter, composeRigSpecPreflight } from "../src/adapters/sqlite-rigspec-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeSeatStatusService, composeSeatSwitchClientService, composeSeatHandoverPlanner, composeSeatHandoverService } from "../src/adapters/sqlite-seat-services-composition.js";
import { composeRestoreOrchestrator, type RestoreCompositionDeps } from "../src/adapters/sqlite-restore-composition.js";
import { SqliteNativeEndpoints } from "../src/adapters/sqlite-native-endpoints.js";
import { composePackageInstallService, type ComposedPackageInstallService } from "../src/adapters/sqlite-install-repository.js";
import { composeViewProjector } from "../src/adapters/sqlite-custom-views.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteResumeTokenFacts } from "../src/adapters/sqlite-resume-token-facts.js";
import { SqliteProjectionManifest } from "../src/adapters/sqlite-projection-manifest.js";
import { composeWatchdogAutoRegistration } from "../src/adapters/sqlite-watchdog-registration-facts.js";
import { SqlitePendingRenewal } from "../src/adapters/sqlite-pending-renewal.js";
import { PendingRenewalRunner } from "../src/adapters/pending-renewal-runner.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { discoverResumeToken } from "../src/domain/agent-images/resume-token-discovery.js";
import { composeSnapshotCapturer } from "../src/adapters/sqlite-snapshot-capturer-composition.js";
import { SqliteEdgGraphStore } from "../src/adapters/sqlite-edg-graph-store.js";
import { composeEdgContinuationService } from "../src/adapters/sqlite-edg-continuation-composition.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { listWakeSessionsBySeat } from "../src/adapters/sqlite-wake-resolve-composition.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { checkedGenerationIdentity } from "../src/adapters/sqlite-seat-identity-guard.js";
import { checkedInventoryCaptureOptions } from "../src/adapters/sqlite-inventory-capture-guard.js";
import { ShadowCapture } from "../src/domain/shadow-capture.js";
import { openPrivateShadowWriter } from "../src/adapters/node-shadow-writer.js";
import { RuntimeSeatPorts } from "../src/adapters/runtime-seat-ports.js";
import { ComposedRetiredTargetHandler } from "../src/adapters/retired-target-handler.js";
import { SqliteReplacementReturns } from "../src/adapters/sqlite-replacement-returns.js";
import { SqliteGuardNodeTargets } from "../src/adapters/sqlite-guard-node-targets.js";
import { SqliteAttentionBoard } from "../src/adapters/sqlite-attention-board.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { SqliteMissionControlActionStore } from "../src/adapters/sqlite-mission-control-action-store.js";
import { SqliteMissionControlWriteStore } from "../src/adapters/sqlite-mission-control-write-store.js";
import { SqliteInboxEntries } from "../src/adapters/sqlite-inbox-entries.js";
import { SqliteStreamItems } from "../src/adapters/sqlite-stream-items.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteQueuedMessages } from "../src/adapters/sqlite-queued-messages.js";
import { assertSqliteQueuePortsShare, composeQueueRepository, composeQueueRepositoryFromPorts, sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { assertSqliteOutboxPortsShare } from "../src/adapters/sqlite-outbox-ports.js";
import { SqliteQueueTransitionTelemetry } from "../src/adapters/sqlite-queue-telemetry.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { sqliteSeatHandoverPersistence } from "../src/adapters/sqlite-seat-handover-persistence.js";
import { SqliteSeatInventoryFacts } from "../src/adapters/sqlite-seat-inventory-facts.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SqliteSeatStartupFacts } from "../src/adapters/sqlite-seat-startup-facts.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqlitePersonaLaunchWriter } from "../src/adapters/sqlite-persona-launch-writer.js";
import { SqliteLaunchedPersona } from "../src/adapters/sqlite-launched-persona.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { SqliteTelemetryHistoryFacts } from "../src/adapters/sqlite-telemetry-history-facts.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { SqliteWatchdogHistory } from "../src/adapters/sqlite-watchdog-history.js";
import { SqliteWatchdogEvaluationUnitOfWork } from "../src/adapters/sqlite-watchdog-unit-of-work.js";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { SqliteWorkflowStepTrails } from "../src/adapters/sqlite-workflow-step-trails.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { assertNativeInboxConnections } from "../src/adapters/native-inbox-connections.js";
import { composeContextMonitor } from "../src/adapters/sqlite-context-monitor-composition.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeMissionControlFleetCliCapability } from "../src/adapters/sqlite-mission-control-fleet-composition.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { DefaultOccupantInvalidator } from "../src/domain/occupant-invalidator.js";
import { occupantInvalidatorWatchdog } from "../src/adapters/occupant-invalidator-ports.js";
import { composeIdleGateQitemPolicy, composeWorkflowKeepalivePolicy } from "../src/adapters/sqlite-policy-composition.js";
import { countArchivableTransitions } from "../src/adapters/sqlite-storage-retention.js";
import { composeRunWakeLadderTick, composeQueueRecoveryOwnsWake, composeReadWakeLadderBackstop, composePromptStateReader } from "../src/adapters/sqlite-wake-ladder-composition.js";
import { nodeId } from "../src/domain/node-id.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { composeReconciler } from "../src/adapters/sqlite-reconciler-records.js";
import type { RigSpecSourceService } from "../src/domain/rig-spec-source-service.js";
import { composeRigInstantiator } from "../src/adapters/sqlite-running-name-composition.js";
import { podRigInstantiatorOverSqlite } from "./helpers/pod-instantiator.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { sqliteSeatLifecycleStore } from "../src/adapters/sqlite-seat-lifecycle-ports.js";
import { composeMessageLedger } from "../src/adapters/sqlite-message-ledger-composition.js";
import { composeSessionReconciler } from "../src/adapters/sqlite-session-reconciler-composition.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { composeSessionTransport } from "../src/adapters/sqlite-session-transport-composition.js";
import { SqliteSeatRehydrateCapture } from "../src/adapters/sqlite-seat-rehydrate-capture.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { SqliteSnapshotCaptureStore } from "../src/adapters/sqlite-snapshot-capture-store.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { composeBootstrapOrchestrator } from "../src/adapters/sqlite-running-name-composition.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { composeWorkflowProjector, composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { composeEnsureStuckExceptionItem } from "../src/adapters/sqlite-workflow-exception-composition.js";
import { createApp } from "../src/server.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { BootstrapRepository } from "../src/domain/bootstrap-repository.js";
import { SqliteBootstrapRecords } from "../src/adapters/sqlite-bootstrap-records.js";
import { RuntimeVerifier } from "../src/domain/runtime-verifier.js";
import { SqliteRuntimeVerifications } from "../src/adapters/sqlite-runtime-verifications.js";
import { ExternalInstallExecutor } from "../src/domain/external-install-executor.js";
import { sqliteExternalInstallJournal } from "../src/adapters/sqlite-external-install-journal.js";
import { must } from "./helpers/must.js";

/**
 * workspaces-jtip (pocg.9, PR0 of the b5j3 plan): one mismatch row for every same-connection guard, before any guard moves. sharesConnectionWith
 * is deleted at U12d, and each guard moves to the adapter that owns its transaction first; a row here keeps its text and its refusal pinned
 * through every move (pocg9-rules: each guard keeps its error text and has a mismatch row).
 *
 * A row builds the guard's owner with EVERY collaborator on one database except the one under test, which sits on a second database, and
 * asserts the guard's text verbatim (and its code, for a structured error). A member the owner reads before its guard and the row did not
 * give fails the row with another error: it never passes it.
 *
 * The census at the bottom parses every file under src/ (TypeScript, never a text match) for an `if` whose condition asks a connection
 * question and whose branch throws, and requires one row per connection question in each such condition (`A || B` is two rows).
 */

/** The members a constructor reads before its connection guard. The guard's own text is what every row asserts, so the cast cannot make a row pass. */
function partial<T>(members: Partial<T>): T {
  return members as T;
}

type DB = Database.Database;
const opened: DB[] = [];
function database(): DB {
  const db = createFullTestDb();
  opened.push(db);
  return db;
}
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});

/** Everything a guard's owner may ask about, on one connection. A row overrides exactly one member with its counterpart on another. */
function on(db: DB) {
  const composedRigRepo = composeRigRepository(db);
  const rigRepo = composedRigRepo.repository;
  const sessionRecords = new SqliteSessionRecords(db);
  const sessionRegistry = new SessionRegistry(sessionRecords);
  const eventLog = new SqliteRigEventLog(db);
  const eventBus = new EventBus(eventLog);
  return {
    db,
    endpoints: new SqliteNativeEndpoints(db),
    composedRigRepo, rigRepo,
    sessionRecords,
    sessionNames: new SqliteSessionNameLookup(db),
    sessionRegistry,
    eventLog,
    eventBus,
    discoveryRepo: new SqliteDiscoveryRepository(db),
    rigRecords: new SqliteRigRecords(db, composedRigRepo),
    snapshotRepo: new SqliteSnapshotRepository(db),
    checkpointStore: new SqliteCheckpointStore(db),
    continuityStates: new SqliteContinuityStates(db),
    podRepo: new SqlitePodRepository(db),
    watchdogJobs: new SqliteWatchdogJobs(db, systemClock),
    watchdogHistory: new SqliteWatchdogHistory(db),
    workflowInstances: new SqliteWorkflowInstances(db),
    workflowStepTrails: new SqliteWorkflowStepTrails(db),
    items: sqliteQueuePorts(db).items,
    workflowSpecs: new SqliteWorkflowSpecs(db),
    edgGraphStore: new SqliteEdgGraphStore(db),
    seatWriter: new SqliteSeatWriter(db, sessionRegistry),
    inventory: inventoryOver(db),
    outbox: new OutboxHandler(db),
    outboxPorts: testOutboxPorts(db),
    seatHistory: testSeatHistory(db),
    seatInventoryFacts: testSeatInventoryFacts(db),
    queueRepo: composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock }),
    launchGenerations: testLaunchGenerations(db),
    nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
    launchObservations: new SqliteAppliedLaunchObservations(db),
    storage: new SqliteSessionReconcilerStorage(db),
    startupContext: new SqliteStartupContextWriter(db),
  };
}

/** A preflight reading through the rig repository on `db`: the question RigInstantiator asks of it is answered by that repository. */
function preflightOn(db: DB): ReturnType<typeof composeRigSpecPreflight> {
  return composeRigSpecPreflight(on(db).composedRigRepo, partial<Parameters<typeof composeRigSpecPreflight>[1]>({}));
}

interface Row {
  /** The guard's file under src/, as the census finds it. */
  site: string;
  /** The guard's error text as written in source (a template keeps its `${...}`). */
  text: string;
  /** The structured error's code, where the guard throws one. */
  code?: string;
  /** The message a caller sees, where the source text is a template. */
  message?: string;
  /** Builds the owner with one collaborator on `other` (sync throw, rejection, or a rethrown failure result). */
  act: (db: DB, other: DB) => unknown;
}

const ROWS: Row[] = [
  { site: "adapters/retired-target-handler.ts", text: "Retired target settlement requires one shared database connection",
    act: (db, other) => new ComposedRetiredTargetHandler(new MessageStore(db), { receiptOf: () => ({ kind: "unknown", cause: "test" }) }, new SqliteReplacementReturns(other), on(db).queueRepo) },
  { site: "adapters/retired-target-handler.ts", text: "Retired target settlement requires one shared database connection",
    act: (db, other) => new ComposedRetiredTargetHandler(new MessageStore(db), { receiptOf: () => ({ kind: "unknown", cause: "test" }) }, new SqliteReplacementReturns(db), on(other).queueRepo) },
  { site: "adapters/sqlite-queue-ports.ts", text: "QueueRepository: replacement returns must share the queue database connection",
    act: (db, other) => { on(db).queueRepo.attachReplacementReturns(new SqliteReplacementReturns(other)); } },
  { site: "adapters/sqlite-install-repository.ts", text: "PackageInstallService: installRepo must share the same db handle",
    act: (db, other) => { const s = createTestApp(db); return composePackageInstallService({ installRepo: s.installRepo, installEngine: s.installEngine, installVerifier: s.installVerifier, packageRepo: createTestApp(other).packageRepo }); } },
  { site: "adapters/sqlite-seat-attention-reconciler.ts", text: "SeatAttentionReconciler: seat reader must share the same database connection",
    act: (db, other) => composeSeatAttentionReconciler(partial<Parameters<typeof composeSeatAttentionReconciler>[0]>({ rotationStore: new SqliteSeatRotationStore(db), seatReader: new SqliteSeatReader(other) })) },
  { site: "adapters/sqlite-seat-identity-guard.ts", text: "generation record: seatInventory must share the session registry database connection",
    act: (db, other) => checkedGenerationIdentity(on(other).inventory, on(db).sessionRegistry, nodeId("mismatch")) },
  { site: "adapters/sqlite-inventory-capture-guard.ts", text: "inventory capture: sessionRecords must share the rig repository database connection",
    act: (db, other) => checkedInventoryCaptureOptions(on(other).sessionRecords, new ShadowCapture({ destination: "/unused", maxRecords: 1, maxBytes: 1024, capacity: 1, maxQueuedBytes: 1024, maxObservationBytes: 1024 }, openPrivateShadowWriter), on(db).composedRigRepo) },
  { site: "adapters/sqlite-workflow-composition.ts", text: "WorkflowRuntime: Queue items must share the runtime database connection",
    act: (db, other) => composeWorkflowRuntime(partial<Parameters<typeof composeWorkflowRuntime>[0]>({ ...on(db), queueRepo: on(other).queueRepo })) },
  { site: "adapters/sqlite-edg-continuation-composition.ts", text: "EdgContinuation: edgGraphStore must share the database connection with db",
    act: (db, other) => composeEdgContinuationService({ clock: clockFrom(() => instantOf(new Date())), db, queueRepo: on(db).queueRepo, edgGraphStore: new SqliteEdgGraphStore(other) }) },
  { site: "adapters/sqlite-edg-continuation-composition.ts", text: "EdgContinuation: queueRepo must share the database connection with db",
    act: (db, other) => composeEdgContinuationService({ clock: clockFrom(() => instantOf(new Date())), db, queueRepo: on(other).queueRepo, edgGraphStore: new SqliteEdgGraphStore(db) }) },
  { site: "adapters/sqlite-workflow-exception-composition.ts", text: "Stuck exception: Queue items must share the exception database connection",
    act: (db, other) => composeEnsureStuckExceptionItem(partial<Parameters<typeof composeEnsureStuckExceptionItem>[0]>({ db, queueRepo: on(other).queueRepo })) },
  { site: "adapters/sqlite-wake-ladder-composition.ts", text: "Wake ladder: Queue items must share the ladder database connection",
    act: async (db, other) => { const result = await composeRunWakeLadderTick({ clock: queueClock(() => new Date()),  db, queueRepo: on(other).queueRepo, log: () => { return; } }); if (result.outcome === "failed") throw new Error(result.error); } },
  { site: "adapters/sqlite-wake-ladder-composition.ts", text: "Queue recovery items must share the wake ladder database connection",
    act: (db, other) => composeQueueRecoveryOwnsWake(db, sqliteQueuePorts(db).transitions, sqliteQueuePorts(other).items, null) },
  { site: "adapters/sqlite-wake-ladder-composition.ts", text: "Queue recovery items must share the wake ladder database connection",
    act: (db, other) => composeReadWakeLadderBackstop(db, new Date(), sqliteQueuePorts(db).transitions, sqliteQueuePorts(other).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(db), qitemId("source")) },
  { site: "adapters/sqlite-wake-ladder-composition.ts", text: "Queue recovery owner must share the wake ladder database connection",
    act: (db, other) => composeReadWakeLadderBackstop(db, new Date(), sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, sqliteQueuePorts(other).recoveryOwner, new SqliteSessionNameLookup(db), qitemId("source")) },
  { site: "adapters/sqlite-wake-ladder-composition.ts", text: "Queue recovery session names must share the wake ladder database connection",
    act: (db, other) => composeReadWakeLadderBackstop(db, new Date(), sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, sqliteQueuePorts(db).recoveryOwner, new SqliteSessionNameLookup(other), qitemId("source")) },
  { site: "adapters/sqlite-wake-ladder-composition.ts", text: "Prompt state session names must share the database connection",
    act: (db, other) => composePromptStateReader({ db, sessionNames: new SqliteSessionNameLookup(other) }) },
  { site: "adapters/sqlite-snapshot-capturer-composition.ts", text: "SnapshotCapturer: session names must share the same database connection",
    act: (db, other) => composeSnapshotCapturer(partial<Parameters<typeof composeSnapshotCapturer>[0]>({ db, sessionNames: new SqliteSessionNameLookup(other) })) },
  { site: "adapters/sqlite-snapshot-capturer-composition.ts", text: "SnapshotCapturer: resume facts must share the same database connection",
    act: (db, other) => composeSnapshotCapturer(partial<Parameters<typeof composeSnapshotCapturer>[0]>({ db, sessionNames: new SqliteSessionNameLookup(db), resumeFacts: new SqliteResumeTokenFacts(other, new SqliteSessionNameLookup(other)) })) },
  { site: "adapters/sqlite-resume-token-facts.ts", text: "resume-token discovery: session names must share the same database connection",
    act: (db, other) => discoverResumeToken(new SqliteResumeTokenFacts(db, new SqliteSessionNameLookup(other)), "source@rig") },
  { site: "adapters/sqlite-agent-activity-sessions.ts", text: "AgentActivityStore: session names must share the same database connection",
    act: (db, other) => new AgentActivityStore(partial<ConstructorParameters<typeof AgentActivityStore>[0]>({ sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(other)) })) },
  // ---- adapters ----
  { site: "adapters/sqlite-guard-node-targets.ts", text: "SqliteGuardNodeTargets: session records must share the same database connection",
    act: (db, other) => new SqliteGuardNodeTargets(db, new SqliteSessionRecords(other)) },
  { site: "adapters/sqlite-watchdog-unit-of-work.ts", text: "WatchdogEvaluationUnitOfWork: jobsRepo must share the same database connection",
    act: (db, other) => new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo: on(other).watchdogJobs, historyLog: on(db).watchdogHistory, eventBus: on(db).eventBus }) },
  { site: "adapters/sqlite-watchdog-unit-of-work.ts", text: "WatchdogEvaluationUnitOfWork: historyLog must share the same database connection",
    act: (db, other) => new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo: on(db).watchdogJobs, historyLog: on(other).watchdogHistory, eventBus: on(db).eventBus }) },
  { site: "adapters/sqlite-watchdog-unit-of-work.ts", text: "WatchdogEvaluationUnitOfWork: eventBus must share the same database connection",
    act: (db, other) => new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo: on(db).watchdogJobs, historyLog: on(db).watchdogHistory, eventBus: on(other).eventBus }) },
  { site: "adapters/sqlite-operator-resume-token.ts", text: "SqliteOperatorResumeTokenStore: sessionRecords must share the same database connection",
    act: (db, other) => new SqliteOperatorResumeTokenStore(db, on(other).sessionRecords) },
  { site: "adapters/sqlite-operator-resume-token.ts", text: "OperatorResumeTokenService: eventBus must share the rig repository's db handle",
    act: (db, other) => composeOperatorResumeTokenService(on(db).composedRigRepo, { sessionRecords: on(db).sessionRecords, eventBus: on(other).eventBus }) },
  { site: "adapters/sqlite-operator-resume-token.ts", text: "OperatorResumeTokenService: sessionRecords must share the rig repository's db handle",
    act: (db, other) => composeOperatorResumeTokenService(on(db).composedRigRepo, { sessionRecords: on(other).sessionRecords, eventBus: on(db).eventBus }) },
  { site: "adapters/runtime-seat-ports.ts", text: "RuntimeSeatPorts: the event log must write through the same database connection as the ports' own (db)",
    act: (db, other) => new RuntimeSeatPorts(partial<ConstructorParameters<typeof RuntimeSeatPorts>[0]>({ db, eventLog: on(other).eventLog })) },
  { site: "adapters/sqlite-mission-control-write-store.ts", code: "action_log_other_connection",
    text: "the mission-control action log writes through a different database connection than the write contract's own (deps.db); its appends would fall outside the contract's transaction",
    act: (db, other) => new SqliteMissionControlWriteStore(partial<ConstructorParameters<typeof SqliteMissionControlWriteStore>[0]>({
      ...on(db), actionLog: new MissionControlActionLog(new SqliteMissionControlActionStore(other)) })) },
  { site: "adapters/sqlite-mission-control-write-store.ts", code: "event_bus_other_connection",
    text: "the event bus persists through a different database connection than the write store's own (deps.db); the verb's event and its notify envelope would fall outside the store's transaction",
    act: (db, other) => new SqliteMissionControlWriteStore(partial<ConstructorParameters<typeof SqliteMissionControlWriteStore>[0]>({
      ...on(db), actionLog: new MissionControlActionLog(new SqliteMissionControlActionStore(db)), eventBus: on(other).eventBus })) },
  { site: "adapters/sqlite-mission-control-write-store.ts", code: "queue_other_connection",
    text: "the queue repository writes through a different database connection than the write store's own (deps.db); the close, the successor and the wake intent would fall outside the store's transaction",
    act: (db, other) => new SqliteMissionControlWriteStore(partial<ConstructorParameters<typeof SqliteMissionControlWriteStore>[0]>({
      ...on(db), actionLog: new MissionControlActionLog(new SqliteMissionControlActionStore(db)), queueRepo: on(other).queueRepo })) },
  { site: "adapters/sqlite-inbox-entries.ts", text: "SqliteInboxEntries: queue repository must use the same database connection",
    act: (db, other) => new SqliteInboxEntries(db, on(db).eventBus, on(other).queueRepo) },
  { site: "adapters/sqlite-inbox-entries.ts", text: "SqliteInboxEntries: event bus must use the same database connection",
    act: (db, other) => new SqliteInboxEntries(db, on(other).eventBus, on(db).queueRepo) },
  { site: "adapters/sqlite-stream-items.ts", text: "SqliteStreamItems: event bus must use the same database connection",
    act: (db, other) => new SqliteStreamItems(db, on(other).eventBus, nodeMonotonicClock) },
  { site: "adapters/sqlite-seat-writer.ts", text: "SqliteSeatWriter: the SessionRegistry is on a different connection than the writer; its status writes would escape the writer's transaction",
    act: (db, other) => new SqliteSeatWriter(db, on(other).sessionRegistry) },
  { site: "adapters/sqlite-seat-services-composition.ts", text: "SeatHandoverService: rigRepo must share the same db handle",
    act: (db, other) => composeSeatHandoverService(on(other).composedRigRepo, partial<Parameters<typeof composeSeatHandoverService>[1]>({ ...on(db), nativePermissions: on(other).nativePermissions, launchObservations: on(other).launchObservations, seatHandoverPersistence: sqliteSeatHandoverPersistence(db) })) },
  ...(["sessionRegistry", "sessionRecords", "eventBus", "discoveryRepo", "launchGenerations"] as const).map((member): Row => ({
    site: "adapters/sqlite-seat-handover-persistence.ts", text: `SeatHandoverService: ${member} must share the same db handle`,
    act: (db, other) => sqliteSeatHandoverPersistence(db)(partial<Parameters<ReturnType<typeof sqliteSeatHandoverPersistence>>[0]>({ ...on(db), [member]: on(other)[member] })),
  })),
  { site: "adapters/sqlite-seat-handover-persistence.ts", text: "SeatHandoverService: occupantInvalidator must share the same db handle",
    act: (db, other) => sqliteSeatHandoverPersistence(db)(partial<Parameters<ReturnType<typeof sqliteSeatHandoverPersistence>>[0]>({
      ...on(db), occupantInvalidator: new DefaultOccupantInvalidator({ enforcer: { invalidateOccupant() { return; } }, contextUsage: { invalidateOccupantSidecar() { return; } }, watchdog: occupantInvalidatorWatchdog(on(other).watchdogJobs) }),
    })) },
  { site: "adapters/sqlite-seat-reader.ts", text: "SqliteSeatReader: session records must share the database connection",
    act: (db, other) => new SqliteSeatReader(db, on(other).sessionRecords) },

  // ---- the native inbox and the event log ----
  { site: "adapters/native-inbox-connections.ts", text: "ClaudeNativeInbox: session names must read the same database connection as db",
    act: (db, other) => { assertNativeInboxConnections(db, partial<Parameters<typeof assertNativeInboxConnections>[1]>({ ...on(db), sessionNames: on(other).sessionNames })); } },
  { site: "adapters/native-inbox-connections.ts", text: "ClaudeNativeInbox: the event log must write through the same database connection as the inbox's own (db)",
    act: (db, other) => { assertNativeInboxConnections(db, partial<Parameters<typeof assertNativeInboxConnections>[1]>({ ...on(db), eventLog: on(other).eventLog })); } },
  { site: "adapters/native-inbox-connections.ts", text: "ClaudeNativeInbox requires an OutboxCustody bound to the SAME database connection as deps.db: a split DB breaks the atomic native send",
    act: (db, other) => { assertNativeInboxConnections(db, partial<Parameters<typeof assertNativeInboxConnections>[1]>({ ...on(db), outbox: on(other).outbox })); } },
  { site: "adapters/sqlite-context-monitor-composition.ts", text: "ContextMonitor: the event log must read through the same database connection as the monitor's own (db)",
    act: (db, other) => composeContextMonitor(db, partial<Parameters<typeof composeContextMonitor>[1]>({}), on(db).seatWriter, on(other).eventLog, new SqliteSeatStartupFacts(db), c5WallClock) },
  { site: "adapters/sqlite-context-monitor-composition.ts", text: "ContextMonitor: startup facts must read through the same database connection",
    act: (db, other) => composeContextMonitor(db, partial<Parameters<typeof composeContextMonitor>[1]>({}), on(db).seatWriter, on(db).eventLog, new SqliteSeatStartupFacts(other), c5WallClock) },
  { site: "adapters/sqlite-seat-services-composition.ts", text: "SeatStatusService: the event log must write through the same database connection as the rig repository's",
    act: (db, other) => composeSeatStatusService(on(db).composedRigRepo, { ...on(db), eventLog: on(other).eventLog }) },

  // ---- watchdog jobs readers ----
  { site: "adapters/sqlite-policy-composition.ts", text: "makeIdleGateQitemPolicy: watchdog jobs must use the same database connection as db",
    act: (db, other) => composeIdleGateQitemPolicy(partial<Parameters<typeof composeIdleGateQitemPolicy>[0]>({ db, watchdogJobs: on(other).watchdogJobs })) },
  { site: "adapters/sqlite-policy-composition.ts", text: "makeIdleGateQitemPolicy: Queue items must use the same database connection as db",
    act: (db, other) => composeIdleGateQitemPolicy(partial<Parameters<typeof composeIdleGateQitemPolicy>[0]>({ db, watchdogJobs: on(db).watchdogJobs, queueItems: on(other).items, queueTransitions: new SqliteQueueTransitions(db) })) },
  { site: "adapters/sqlite-policy-composition.ts", text: "makeIdleGateQitemPolicy: Queue transitions must use the same database connection as db",
    act: (db, other) => composeIdleGateQitemPolicy(partial<Parameters<typeof composeIdleGateQitemPolicy>[0]>({ db, watchdogJobs: on(db).watchdogJobs, queueItems: on(db).items, queueTransitions: new SqliteQueueTransitions(other) })) },
  { site: "adapters/sqlite-policy-composition.ts", text: "makeWorkflowKeepalivePolicy: workflowInstances must read the same database connection as db",
    act: (db, other) => composeWorkflowKeepalivePolicy({ ...partial<Parameters<typeof composeWorkflowKeepalivePolicy>[0]>({ ...on(db), queueItems: on(db).items, workflowInstances: on(other).workflowInstances }), clock: systemClock }) },
  { site: "adapters/sqlite-policy-composition.ts", text: "makeWorkflowKeepalivePolicy: Queue items must share the same database connection as db",
    act: (db, other) => composeWorkflowKeepalivePolicy({ ...partial<Parameters<typeof composeWorkflowKeepalivePolicy>[0]>({ ...on(db), queueItems: on(other).items }), clock: systemClock }) },
  { site: "adapters/sqlite-policy-composition.ts", text: "makeWorkflowKeepalivePolicy: watchdog jobs must use the same database connection as db",
    act: (db, other) => composeWorkflowKeepalivePolicy({ ...partial<Parameters<typeof composeWorkflowKeepalivePolicy>[0]>({ ...on(db), queueItems: on(db).items, watchdogJobs: on(other).watchdogJobs }), clock: systemClock }) },
  { site: "adapters/sqlite-watchdog-registration-facts.ts", text: "WatchdogAutoRegistration: watchdog jobs must use the same database connection as db",
    act: (db, other) => composeWatchdogAutoRegistration(db, partial<Parameters<typeof composeWatchdogAutoRegistration>[1]>({ jobsRepo: on(other).watchdogJobs })) },
  { site: "adapters/sqlite-custom-views.ts", text: "ViewProjector: Queue items must use the same database connection as db",
    act: (db, other) => composeViewProjector(db, sqliteQueuePorts(db).transitions, on(other).items, { clock: systemClock }) },


  // ---- queue and outbox ports ----
  ...(["watchdogJobs", "transitions", "items", "wakes", "telemetry", "recoveryOwner", "sessionNames"] as const).map((member): Row => ({
    site: "adapters/sqlite-queue-ports.ts",
    text: member === "watchdogJobs" ? "QueueRepository: watchdog jobs must use the same database connection as db" : `QueueRepository: queuePorts.${member} must share the repository's database connection`,
    act: (db, other) => { assertSqliteQueuePortsShare(db, { ...sqliteQueuePorts(db), [member]: sqliteQueuePorts(other)[member] }); },
  })),
  { site: "adapters/sqlite-queue-ports.ts", text: "QueueRepository: watchdog jobs must use the same database connection as db",
    act: (db, other) => { on(db).queueRepo.attachWatchdogJobsRepository(on(other).watchdogJobs); } },
  { site: "adapters/sqlite-queue-ports.ts", code: "outbox_db_mismatch",
    text: "attachOutbox requires an OutboxHandler bound to the SAME database connection as the queue repository — a split DB breaks the atomic close+intent seam",
    act: (db, other) => { on(db).queueRepo.attachOutbox(on(other).outbox, testOutboxPorts(db).seatDirectory); } },
  ...(["outbox", "seatMessages"] as const).map((member): Row => ({
    site: "adapters/sqlite-outbox-ports.ts",
    text: "${owner} requires outboxPorts bound to the SAME database connection as its own db: a split DB breaks the atomic outbox writes",
    message: "RowOwner requires outboxPorts bound to the SAME database connection as its own db: a split DB breaks the atomic outbox writes",
    act: (db, other) => { assertSqliteOutboxPortsShare(db, { ...testOutboxPorts(db), [member]: member === "outbox" ? new OutboxHandler(other) : new MessageStore(other) }, "RowOwner"); },
  })),
  { site: "adapters/sqlite-message-ledger-composition.ts", text: "MessageLedger requires an OutboxCustody bound to the SAME database connection as its own db: a split DB breaks the atomic accept",
    act: (db, other) => composeMessageLedger(db, on(other).outbox) },
  { site: "adapters/sqlite-telemetry-history-facts.ts", text: "telemetry_queue_source_unavailable",
    act: (db, other) => new SqliteTelemetryHistoryFacts(db, new SqliteQueueTransitionTelemetry(other)) },

  { site: "adapters/sqlite-wake-resolve-composition.ts", text: "Wake session names must share the database connection",
    act: (db, other) => listWakeSessionsBySeat(db, new SqliteSessionNameLookup(other), "nobody@rig") },
  { site: "adapters/sqlite-session-transport-composition.ts", text: "SessionTransport: sessionNameLookup must share the same db handle",
    act: (db, other) => composeSessionTransport(on(db).composedRigRepo, { ...partial<Parameters<typeof composeSessionTransport>[1]>({ ...on(db), sessionRecords: on(other).sessionRecords }), clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock }) },
  { site: "adapters/sqlite-session-transport-composition.ts", text: "SessionTransport: rigRepo must share the same db handle",
    act: (db, other) => composeSessionTransport(on(other).composedRigRepo, { ...partial<Parameters<typeof composeSessionTransport>[1]>({ ...on(db) }), clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock }) },
  { site: "adapters/sqlite-session-transport-composition.ts", text: "SessionTransport requires outboxPorts bound to the SAME database connection as its own db: a split DB breaks the atomic outbox writes",
    act: (db, other) => composeSessionTransport(on(db).composedRigRepo, { ...partial<Parameters<typeof composeSessionTransport>[1]>({ ...on(db), outboxPorts: testOutboxPorts(other) }), clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock }) },
  { site: "adapters/sqlite-session-transport-composition.ts", text: "SessionTransport requires outboxPorts bound to the SAME database connection as its own db: a split DB breaks the atomic outbox writes",
    act: (db, other) => composeSessionTransport(on(db).composedRigRepo, { ...partial<Parameters<typeof composeSessionTransport>[1]>({ ...on(db), outboxPorts: { ...testOutboxPorts(db), seatMessages: testOutboxPorts(other).seatMessages } }), clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock }) },
  { site: "adapters/sqlite-session-transport-composition.ts", text: "SessionTransport: sessionRecords must share the same db handle",
    act: (db) => composeSessionTransport(on(db).composedRigRepo, { ...partial<Parameters<typeof composeSessionTransport>[1]>({ ...on(db), sessionRecords: partial<Parameters<typeof composeSessionTransport>[1]["sessionRecords"]>({ sessionNameLookup: on(db).sessionNames }) }), clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock }) },
  { site: "adapters/sqlite-session-transport-composition.ts", text: "SessionTransport: seatInventoryFacts must share the same db handle",
    act: (db, other) => composeSessionTransport(on(db).composedRigRepo, { ...partial<Parameters<typeof composeSessionTransport>[1]>({ ...on(db), seatInventoryFacts: testSeatInventoryFacts(other) }), clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock }) },
  // ---- seat inventory, launch and sessions ----
  { site: "adapters/sqlite-seat-inventory-facts.ts", text: "SeatInventoryService: the seat reader must read the same database connection as the facts (identity is read inside the facts' one snapshot)",
    act: (db, other) => new SqliteSeatInventoryFacts(db, new SqliteSeatReader(other)) },
  // workspaces-yn3o.1: these guards compared a handle with rigRepo.db; they ask the repository now, and each has its row.
  { site: "adapters/sqlite-lifecycle-a-composition.ts", text: "NodeLauncher: rigRepo must share the same db handle",
    act: (db, other) => composeNodeLauncher(on(other).composedRigRepo, partial<Parameters<typeof composeNodeLauncher>[1]>({ ...on(db), host: fixedHostEnvironment() })) },
  ...(["sessionRegistry", "eventBus"] as const).map((member): Row => ({
    site: "adapters/sqlite-lifecycle-a-composition.ts", text: `NodeLauncher: ${member} must share the same db handle`,
    act: (db, other) => composeNodeLauncher(on(db).composedRigRepo, partial<Parameters<typeof composeNodeLauncher>[1]>({ ...on(db), host: fixedHostEnvironment(), [member]: on(other)[member] })),
  })),
  { site: "adapters/sqlite-lifecycle-a-composition.ts", text: "NodeLauncher: personaLaunchWriter must share the same db handle",
    act: (db, other) => composeNodeLauncher(on(db).composedRigRepo, partial<Parameters<typeof composeNodeLauncher>[1]>({ ...on(db), host: fixedHostEnvironment(), personaLaunchWriter: new SqlitePersonaLaunchWriter(other) })) },
  { site: "adapters/sqlite-seat-attention-reconciler.ts", text: "PaneIdentity: personaLaunchWriter must share the same db handle",
    act: (db, other) => rebindAndVerifyPaneIdentityOverSqlite(partial<Parameters<typeof rebindAndVerifyPaneIdentityOverSqlite>[0]>({ rotationStore: new SqliteSeatRotationStore(db), personaLaunch: { writer: new SqlitePersonaLaunchWriter(other), sessionId: "s" } })) },
  { site: "adapters/sqlite-rigspec-composition.ts", text: "RigSpecExporter: rigRepo and sessionRegistry must share the same db handle",
    act: (db, other) => composeRigSpecExporter(on(other).composedRigRepo, { sessionRegistry: on(db).sessionRegistry, sessionRecords: on(db).sessionRecords }) },
  { site: "adapters/sqlite-rig-records.ts", text: "SqliteRigRecords: the rig repository must share the adapter's db handle",
    act: (db, other) => new SqliteRigRecords(db, on(other).composedRigRepo) },
  { site: "adapters/sqlite-rig-materialization-store.ts", text: "RigInstantiator: rigRepo must share the same db handle",
    act: (db, other) => new SqliteRigMaterializationStore(db, on(other).composedRigRepo, new SqliteRigRecords(db, on(db).composedRigRepo)) },
  { site: "adapters/sqlite-rig-materialization-store.ts", text: "RigMaterializationStore: the rig records must share the same db handle",
    act: (db, other) => new SqliteRigMaterializationStore(db, on(db).composedRigRepo, new SqliteRigRecords(other, on(other).composedRigRepo)) },
  { site: "adapters/sqlite-running-name-composition.ts", text: "RigInstantiator: rigRepo must share the same db handle",
    act: (db, other) => composeRigInstantiator(partial<Parameters<typeof composeRigInstantiator>[0]>({
      ...on(db), nodeLauncher: partial<ComposedNodeLauncher>({ sharesConnectionWith: (handle: unknown) => handle === db }), preflight: preflightOn(db), composedRigRepo: on(other).composedRigRepo })) },
  ...(["sessionRegistry", "eventBus"] as const).map((member): Row => ({
    site: "adapters/sqlite-running-name-composition.ts", text: `RigInstantiator: ${member} must share the same db handle`,
    act: (db, other) => composeRigInstantiator(partial<Parameters<typeof composeRigInstantiator>[0]>({
      ...on(db), nodeLauncher: partial<ComposedNodeLauncher>({ sharesConnectionWith: (handle: unknown) => handle === db }), preflight: preflightOn(db), [member]: on(other)[member] })),
  })),
  { site: "adapters/sqlite-running-name-composition.ts", text: "RigInstantiator: nodeLauncher must share the same db handle",
    act: (db, other) => composeRigInstantiator(partial<Parameters<typeof composeRigInstantiator>[0]>({
      ...on(db), nodeLauncher: partial<ComposedNodeLauncher>({ sharesConnectionWith: (handle: unknown) => handle === other }), preflight: preflightOn(db) })) },
  { site: "adapters/sqlite-running-name-composition.ts", text: "RigInstantiator: preflight must share the same db handle",
    act: (db, other) => composeRigInstantiator(partial<Parameters<typeof composeRigInstantiator>[0]>({
      ...on(db), nodeLauncher: partial<ComposedNodeLauncher>({ sharesConnectionWith: (handle: unknown) => handle === db }), preflight: preflightOn(other) })) },
  { site: "adapters/sqlite-running-name-composition.ts", text: "PodRigInstantiator: seatEffortReads must share the same db handle",
    act: (db, other) => podRigInstantiatorOverSqlite(partial<Parameters<typeof podRigInstantiatorOverSqlite>[0]>({ ...on(db), seatEffortReads: new SqliteSeatReader(other) })) },
  { site: "adapters/sqlite-restore-composition.ts", text: "RestoreOrchestrator: seatEffortReads must share the same db handle",
    act: (db, other) => composeRestoreOrchestrator(partial<RestoreCompositionDeps>({ ...on(db), seatEffortReads: new SqliteSeatReader(other) })).orchestrator },
  { site: "adapters/sqlite-running-name-composition.ts", text: "PodRigInstantiator: projectionManifest must share the same db handle",
    act: (db, other) => podRigInstantiatorOverSqlite(withSeatEffortReads(partial<Parameters<typeof podRigInstantiatorOverSqlite>[0]>({ ...on(db), projectionManifest: new SqliteProjectionManifest(other) }))) },
  { site: "adapters/sqlite-running-name-composition.ts", text: "PodRigInstantiator: rigRepo must share the same db handle",
    act: (db, other) => podRigInstantiatorOverSqlite(withSeatEffortReads(partial<Parameters<typeof podRigInstantiatorOverSqlite>[0]>({
      ...on(db), nodeLauncher: partial<ComposedNodeLauncher>({ sharesConnectionWith: (handle: unknown) => handle === db }), composedRigRepo: on(other).composedRigRepo }))) },
  ...(["sessionRegistry", "eventBus"] as const).map((member): Row => ({
    site: "adapters/sqlite-running-name-composition.ts", text: `PodRigInstantiator: ${member} must share the same db handle`,
    act: (db, other) => podRigInstantiatorOverSqlite(withSeatEffortReads(partial<Parameters<typeof podRigInstantiatorOverSqlite>[0]>({
      ...on(db), nodeLauncher: partial<ComposedNodeLauncher>({ sharesConnectionWith: (handle: unknown) => handle === db }), [member]: on(other)[member] }))),
  })),
  { site: "adapters/sqlite-running-name-composition.ts", text: "PodRigInstantiator: nodeLauncher must share the same db handle",
    act: (db, other) => podRigInstantiatorOverSqlite(withSeatEffortReads(partial<Parameters<typeof podRigInstantiatorOverSqlite>[0]>({
      ...on(db), nodeLauncher: partial<ComposedNodeLauncher>({ sharesConnectionWith: (handle: unknown) => handle === other }) }))) },
  { site: "adapters/sqlite-lifecycle-a-composition.ts", text: "NodeLauncher: seatWriter must share the same db handle",
    act: (db, other) => composeNodeLauncher(on(db).composedRigRepo, partial<Parameters<typeof composeNodeLauncher>[1]>({ ...on(db), host: fixedHostEnvironment(), seatWriter: on(other).seatWriter })) },
  { site: "adapters/sqlite-reconciler-records.ts", text: "Reconciler: sessionRecords must share the same db handle",
    act: (db, other) => composeReconciler(db, partial<Parameters<typeof composeReconciler>[1]>({ ...on(db), sessionRecords: on(other).sessionRecords })) },
  { site: "adapters/sqlite-reconciler-records.ts", text: "Reconciler: eventBus must share the same db handle",
    act: (db, other) => composeReconciler(db, partial<Parameters<typeof composeReconciler>[1]>({ ...on(db), eventBus: on(other).eventBus })) },
  { site: "adapters/sqlite-rigspec-composition.ts", text: "RigSpecExporter: podRepo must share the same db handle",
    act: (db, other) => composeRigSpecExporter(on(db).composedRigRepo, { ...on(db), podRepo: on(other).podRepo }) },
  ...(["composedRigRepo", "sessionNames", "sessionRecords", "eventBus", "seatWriter"] as const).map((member): Row => ({
    site: "adapters/sqlite-session-reconciler-composition.ts", text: `SessionReconciler: ${member === "composedRigRepo" ? "rigRepo" : member} must share the same db handle`,
    act: (db, other) => composeSessionReconciler(
      member === "composedRigRepo" ? on(other).composedRigRepo : on(db).composedRigRepo,
      partial<Parameters<typeof composeSessionReconciler>[1]>({ ...on(db), ...(member === "composedRigRepo" ? {} : { [member]: on(other)[member] }) }),
    ),
  })),
  // workspaces-pocg.15.4 N1: every holder of the native permission store refuses one on another database.
  // workspaces-yn3o.2: the orchestrators no longer build a RigRepository from their handle; each takes one and refuses one on another connection.
  { site: "adapters/sqlite-lifecycle-a-composition.ts", text: "StartupOrchestrator: launchObservations must share the same db handle",
    act: (db, other) => composeStartupOrchestrator(on(db).composedRigRepo, partial<Parameters<typeof composeStartupOrchestrator>[1]>({ ...on(db), launchObservations: on(other).launchObservations })) },
  { site: "adapters/sqlite-restore-composition.ts", text: "RestoreOrchestrator: launchObservations must share the same db handle",
    act: (db, other) => composeRestoreOrchestrator(withSeatEffortReads(partial<RestoreCompositionDeps>({
      ...on(db), launchObservations: on(other).launchObservations, outboxPorts: testOutboxPorts(db),
      startupStore: partial<RestoreCompositionDeps["startupStore"]>({}),
      snapshotCapture: partial<SnapshotCapture>({ captureStore: new SqliteSnapshotCaptureStore(db) }),
      nodeLauncher: partial<RestoreCompositionDeps["nodeLauncher"]>({ sharesConnectionWith: (handle: unknown) => handle === db }),
    }))).orchestrator },
  { site: "adapters/sqlite-lifecycle-a-composition.ts", text: "StartupOrchestrator: rigRepo must share the same db handle",
    act: (db, other) => composeStartupOrchestrator(on(other).composedRigRepo, partial<Parameters<typeof composeStartupOrchestrator>[1]>({ ...on(db) })) },
  { site: "adapters/sqlite-lifecycle-a-composition.ts", text: "StartupOrchestrator: seatWriter must share the same db handle",
    act: (db, other) => composeStartupOrchestrator(on(db).composedRigRepo, partial<Parameters<typeof composeStartupOrchestrator>[1]>({ ...on(db), seatWriter: on(other).seatWriter })) },
  { site: "adapters/sqlite-running-name-composition.ts", text: "BootstrapOrchestrator: bootstrapRepo must share the same db handle",
    act: (db, other) => composeBootstrapOrchestrator(partial<Parameters<typeof composeBootstrapOrchestrator>[0]>({ db, composedRigRepo: on(db).composedRigRepo,
      bootstrapRepo: new BootstrapRepository(new SqliteBootstrapRecords(other)) })) },
  { site: "adapters/sqlite-running-name-composition.ts", text: "BootstrapOrchestrator: runtimeVerifier must share the same db handle",
    act: (db, other) => composeBootstrapOrchestrator(partial<Parameters<typeof composeBootstrapOrchestrator>[0]>({ db, composedRigRepo: on(db).composedRigRepo,
      bootstrapRepo: new BootstrapRepository(new SqliteBootstrapRecords(db)),
      runtimeVerifier: new RuntimeVerifier({ clock: systemClock, exec: () => Promise.resolve(""), verifications: new SqliteRuntimeVerifications(other) }),
      installExecutor: new ExternalInstallExecutor({ exec: () => Promise.resolve(""), journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } }), packageInstallService: partial<ComposedPackageInstallService>({ sharesConnectionWith: (handle: unknown) => handle === db }) })) },
  { site: "adapters/sqlite-running-name-composition.ts", text: "BootstrapOrchestrator: installExecutor must share the same db handle",
    act: (db, other) => composeBootstrapOrchestrator(partial<Parameters<typeof composeBootstrapOrchestrator>[0]>({ db, composedRigRepo: on(db).composedRigRepo,
      bootstrapRepo: new BootstrapRepository(new SqliteBootstrapRecords(db)), runtimeVerifier: new RuntimeVerifier({ clock: systemClock, exec: () => Promise.resolve(""), verifications: new SqliteRuntimeVerifications(db) }),
      installExecutor: new ExternalInstallExecutor({ exec: () => Promise.resolve(""), journal: sqliteExternalInstallJournal(other), monotonicClock: { nowMs: () => 0 } }), packageInstallService: partial<ComposedPackageInstallService>({ sharesConnectionWith: (handle: unknown) => handle === db }) })) },
  { site: "adapters/sqlite-running-name-composition.ts", text: "BootstrapOrchestrator: packageInstallService must share the same db handle",
    act: (db, other) => composeBootstrapOrchestrator(partial<Parameters<typeof composeBootstrapOrchestrator>[0]>({ db, composedRigRepo: on(db).composedRigRepo,
      bootstrapRepo: new BootstrapRepository(new SqliteBootstrapRecords(db)), runtimeVerifier: new RuntimeVerifier({ clock: systemClock, exec: () => Promise.resolve(""), verifications: new SqliteRuntimeVerifications(db) }),
      installExecutor: new ExternalInstallExecutor({ exec: () => Promise.resolve(""), journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } }), packageInstallService: partial<ComposedPackageInstallService>({ sharesConnectionWith: (handle: unknown) => handle === other }) })) },
  { site: "adapters/sqlite-running-name-composition.ts", text: "BootstrapOrchestrator: rigRepo must share the same db handle",
    act: (db, other) => composeBootstrapOrchestrator(partial<Parameters<typeof composeBootstrapOrchestrator>[0]>({ db,
      bootstrapRepo: new BootstrapRepository(new SqliteBootstrapRecords(db)), runtimeVerifier: new RuntimeVerifier({ clock: systemClock, exec: () => Promise.resolve(""), verifications: new SqliteRuntimeVerifications(db) }),
      installExecutor: new ExternalInstallExecutor({ exec: () => Promise.resolve(""), journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } }), packageInstallService: partial<ComposedPackageInstallService>({ sharesConnectionWith: (handle: unknown) => handle === db }),
      composedRigRepo: on(other).composedRigRepo })) },
  { site: "adapters/sqlite-lifecycle-a-composition.ts", text: "StartupOrchestrator: nativePermissions must share the same db handle",
    act: (db, other) => composeStartupOrchestrator(on(db).composedRigRepo, partial<Parameters<typeof composeStartupOrchestrator>[1]>({ ...on(db), nativePermissions: on(other).nativePermissions })) },
  { site: "adapters/sqlite-lifecycle-a-composition.ts", text: "StartupOrchestrator: personaLaunchWriter must share the same db handle",
    act: (db, other) => composeStartupOrchestrator(on(db).composedRigRepo, partial<Parameters<typeof composeStartupOrchestrator>[1]>({ ...on(db), personaLaunchWriter: new SqlitePersonaLaunchWriter(other) })) },
  { site: "adapters/sqlite-seat-services-composition.ts", text: "SeatStatusService: nativePermissions must share the same db handle",
    act: (db, other) => composeSeatStatusService(on(db).composedRigRepo, { ...on(db), nativePermissions: on(other).nativePermissions }) },
  { site: "adapters/sqlite-seat-services-composition.ts", text: "SeatSwitchClientService: nativePermissions must share the same db handle",
    act: (db, other) => composeSeatSwitchClientService(on(db).composedRigRepo, partial<Parameters<typeof composeSeatSwitchClientService>[1]>({ ...on(db), nativePermissions: on(other).nativePermissions })) },
  { site: "adapters/sqlite-seat-services-composition.ts", text: "SeatHandoverPlanner: nativePermissions must share the same db handle",
    act: (db, other) => composeSeatHandoverPlanner(on(db).composedRigRepo, { ...on(db), nativePermissions: on(other).nativePermissions }) },
  { site: "adapters/sqlite-seat-services-composition.ts", text: "SeatHandoverService: nativePermissions must share the same db handle",
    act: (db, other) => composeSeatHandoverService(on(db).composedRigRepo, partial<Parameters<typeof composeSeatHandoverService>[1]>({ ...on(db), nativePermissions: on(other).nativePermissions, seatHandoverPersistence: sqliteSeatHandoverPersistence(db) })) },
  // workspaces-yn3o.1: the launch-observation store SeatStatusService read through rigRepo.db is handed in; each holder refuses one on another connection.
  { site: "adapters/sqlite-seat-services-composition.ts", text: "SeatStatusService: launchObservations must share the same db handle",
    act: (db, other) => composeSeatStatusService(on(db).composedRigRepo, { ...on(db), launchObservations: on(other).launchObservations }) },
  { site: "adapters/sqlite-seat-services-composition.ts", text: "SeatSwitchClientService: launchObservations must share the same db handle",
    act: (db, other) => composeSeatSwitchClientService(on(db).composedRigRepo, partial<Parameters<typeof composeSeatSwitchClientService>[1]>({ ...on(db), launchObservations: on(other).launchObservations })) },
  { site: "adapters/sqlite-seat-services-composition.ts", text: "SeatHandoverPlanner: launchObservations must share the same db handle",
    act: (db, other) => composeSeatHandoverPlanner(on(db).composedRigRepo, { ...on(db), launchObservations: on(other).launchObservations }) },
  { site: "adapters/sqlite-seat-services-composition.ts", text: "SeatHandoverService: launchObservations must share the same db handle",
    act: (db, other) => composeSeatHandoverService(on(db).composedRigRepo, partial<Parameters<typeof composeSeatHandoverService>[1]>({ ...on(db), launchObservations: on(other).launchObservations, seatHandoverPersistence: sqliteSeatHandoverPersistence(db) })) },
  { site: "adapters/sqlite-lifecycle-a-composition.ts", text: "StartupOrchestrator: sessionRecords must share the same db handle",
    act: (db, other) => composeStartupOrchestrator(on(db).composedRigRepo, partial<Parameters<typeof composeStartupOrchestrator>[1]>({ ...on(db), sessionRecords: on(other).sessionRecords })) },
  { site: "adapters/sqlite-lifecycle-a-composition.ts", text: "StartupOrchestrator: eventBus must share the same db handle",
    act: (db, other) => composeStartupOrchestrator(on(db).composedRigRepo, partial<Parameters<typeof composeStartupOrchestrator>[1]>({ ...on(db), eventBus: on(other).eventBus })) },
  ...(["composedRigRepo", "sessionRecords", "eventBus", "seatWriter"] as const).map((member): Row => ({
    site: "adapters/sqlite-seat-lifecycle-ports.ts", text: `SeatLifecycleService: ${member === "composedRigRepo" ? "rigRepo" : member} must share the same db handle`,
    act: (db, other) => sqliteSeatLifecycleStore(db, { ...on(db), [member]: on(other)[member] }),
  })),

  // ---- rig records, teardown, snapshot and restore ----
  ...(["composedRigRepo", "sessionRecords", "seatWriter", "eventBus", "snapshotRepo", "checkpointStore", "nativePermissions"] as const).map((member): Row => ({
    site: "adapters/sqlite-restore-composition.ts", text: `RestoreOrchestrator: ${member === "composedRigRepo" ? "rigRepo" : member} must share the same db handle`,
    act: (db, other) => composeRestoreOrchestrator(withSeatEffortReads(partial<RestoreCompositionDeps>({
      ...on(db), startupStore: partial<RestoreCompositionDeps["startupStore"]>({}), outboxPorts: testOutboxPorts(db), snapshotCapture: partial<SnapshotCapture>({ captureStore: new SqliteSnapshotCaptureStore(db) }), nodeLauncher: partial<RestoreCompositionDeps["nodeLauncher"]>({ sharesConnectionWith: (handle: unknown) => handle === db }), [member]: on(other)[member] }))).orchestrator,
  })),
  { site: "adapters/sqlite-restore-composition.ts", text: "RestoreOrchestrator: nodeLauncher must share the same db handle",
    act: (db, other) => composeRestoreOrchestrator(withSeatEffortReads(partial<RestoreCompositionDeps>({
      ...on(db), startupStore: partial<RestoreCompositionDeps["startupStore"]>({}), outboxPorts: testOutboxPorts(db), snapshotCapture: partial<SnapshotCapture>({ captureStore: new SqliteSnapshotCaptureStore(db) }), nodeLauncher: partial<RestoreCompositionDeps["nodeLauncher"]>({ sharesConnectionWith: (handle: unknown) => handle === other }) }))).orchestrator },
  { site: "adapters/sqlite-restore-composition.ts", text: "RestoreOrchestrator: snapshotCapture must share the same db handle",
    act: (db, other) => composeRestoreOrchestrator(withSeatEffortReads(partial<RestoreCompositionDeps>({
      ...on(db), startupStore: partial<RestoreCompositionDeps["startupStore"]>({}), outboxPorts: testOutboxPorts(db), snapshotCapture: partial<SnapshotCapture>({ captureStore: new SqliteSnapshotCaptureStore(other) }) }))).orchestrator },
  { site: "adapters/sqlite-lifecycle-b-composition.ts", text: "RigTeardownOrchestrator: snapshotCapture must share the same db handle",
    act: (db, other) => composeRigTeardownOrchestrator(on(db).composedRigRepo, partial<Parameters<typeof composeRigTeardownOrchestrator>[1]>({
      ...on(db), snapshotCapture: partial<SnapshotCapture>({ captureStore: new SqliteSnapshotCaptureStore(other) }) })) },
  { site: "adapters/sqlite-launched-persona.ts", text: "SqliteLaunchedPersona: sessionRecords must share the same db handle",
    act: (db, other) => new SqliteLaunchedPersona(db, new SqliteSessionRecords(other)) },
  { site: "adapters/sqlite-restore-composition.ts", text: "RestoreOrchestrator: personaLaunchWriter must share the same db handle",
    act: (db, other) => composeRestoreOrchestrator(withSeatEffortReads(partial<RestoreCompositionDeps>({ ...on(db), personaLaunchWriter: new SqlitePersonaLaunchWriter(other) }))).orchestrator },
  ...(["composedRigRepo", "sessionRegistry", "eventBus", "snapshotRepo", "checkpointStore", "continuityStates", "podRepo"] as const).map((member): Row => ({
    site: "adapters/sqlite-snapshot-capture.ts", text: `SnapshotCapture: ${member === "composedRigRepo" ? "rigRepo" : member} must share the same db handle`,
    act: (db, other) => new SnapshotCapture(partial<ConstructorParameters<typeof SnapshotCapture>[0]>({ ...on(db), [member]: on(other)[member] })),
  })),
  { site: "adapters/sqlite-storage-retention.ts", text: "queue-retention: transition reader uses a different connection",
    act: (db, other) => countArchivableTransitions(db, { nowIso: "2026-01-01T00:00:00.000Z" }, new SqliteQueueTransitions(other)) },
  { site: "adapters/sqlite-review-records.ts", text: "ReviewGatherer: Queue items must share the same db handle",
    act: (db, other) => new SqliteReviewRecords(db, { queueItems: on(other).items, queueTransitions: new SqliteQueueTransitions(db) }) },
  { site: "adapters/sqlite-review-records.ts", text: "ReviewGatherer: Queue transitions must share the same db handle",
    act: (db, other) => new SqliteReviewRecords(db, { queueItems: on(db).items, queueTransitions: new SqliteQueueTransitions(other) }) },
  { site: "adapters/sqlite-slice-indexes.ts", text: "SliceIndexer: Queue items must use the same database connection as db",
    act: (db, other) => new SqliteSliceIndexes(db, { queueItems: on(other).items }) },
  { site: "adapters/sqlite-whoami-records.ts", text: "WhoamiService: sessionNames must share the same db handle",
    act: (db, other) => new SqliteWhoamiRecords(db, { sessionNames: new SqliteSessionNameLookup(other), podRepo: on(db).podRepo }) },
  { site: "adapters/sqlite-whoami-records.ts", text: "WhoamiService: podRepo must share the same db handle",
    act: (db, other) => new SqliteWhoamiRecords(db, { sessionNames: new SqliteSessionNameLookup(db), podRepo: on(other).podRepo }) },
  { site: "adapters/sqlite-operating-posture-records.ts", text: "OperatingPostureService: workflowInstances must read the same database connection as db",
    act: (db, other) => new SqliteOperatingPostureRecords(db, { sessionNames: new SqliteSessionNameLookup(db), items: on(db).items, workflowInstances: on(other).workflowInstances }) },
  { site: "adapters/sqlite-operating-posture-records.ts", text: "OperatingPostureService: session names must read the same database connection as db",
    act: (db, other) => new SqliteOperatingPostureRecords(db, { sessionNames: new SqliteSessionNameLookup(other), items: on(db).items, workflowInstances: on(db).workflowInstances }) },
  { site: "adapters/sqlite-operating-posture-records.ts", text: "OperatingPostureService: items must read the same database connection as db",
    act: (db, other) => new SqliteOperatingPostureRecords(db, { sessionNames: new SqliteSessionNameLookup(db), items: on(other).items, workflowInstances: on(db).workflowInstances }) },
  ...(["workflowInstances", "workflowStepTrails", "items"] as const).map((member): Row => ({
    site: "adapters/sqlite-slice-detail-rigs.ts", text: `SliceDetailProjector: ${member} must read the same database connection as db`,
    act: (db, other) => new SqliteSliceDetailRigs(db, { workflowInstances: on(db).workflowInstances, workflowStepTrails: on(db).workflowStepTrails, items: on(db).items, [member]: on(other)[member] }),
  })),
  { site: "adapters/sqlite-mission-control-fleet-composition.ts", text: "MissionControlFleetCliCapability: Queue items must share the same db handle",
    act: (db, other) => composeMissionControlFleetCliCapability(partial<Parameters<typeof composeMissionControlFleetCliCapability>[0]>({ db, queueItems: on(other).items })) },
  { site: "adapters/sqlite-lifecycle-b-composition.ts", text: "RigEdgeService: rigRecords must share the same db handle",
    act: (db, other) => composeRigEdgeService({ db, rigRepo: on(db).rigRepo, eventBus: on(db).eventBus, rigRecords: on(other).rigRecords }) },
  ...(["composedRigRepo", "sessionRecords", "discoveryRepo", "eventBus", "queueRepo", "rigRecords"] as const).map((member): Row => ({
    site: "adapters/sqlite-lifecycle-b-composition.ts", text: `RigLifecycleService: ${member === "composedRigRepo" ? "rigRepo" : member} must share the same db handle`,
    act: (db, other) => composeRigLifecycleService(member === "composedRigRepo" ? on(other).composedRigRepo : on(db).composedRigRepo, partial<Parameters<typeof composeRigLifecycleService>[1]>({
      ...on(db), ...(member === "composedRigRepo" ? {} : { [member]: on(other)[member] }),
    })),
  })),
  { site: "adapters/sqlite-lifecycle-b-composition.ts", text: "RigLifecycleService: Queue items must share the same db handle",
    act: (db, other) => {
      const queueRepo = on(db).queueRepo;
      Object.defineProperty(queueRepo, "itemReads", { value: on(other).items });
      return composeRigLifecycleService(on(db).composedRigRepo, partial<Parameters<typeof composeRigLifecycleService>[1]>({ ...on(db), queueRepo }));
    } },
  ...(["composedRigRepo", "sessionRecords", "eventBus", "rigRecords"] as const).map((member): Row => ({
    site: "adapters/sqlite-lifecycle-b-composition.ts", text: `RigTeardownOrchestrator: ${member === "composedRigRepo" ? "rigRepo" : member} must share the same db handle`,
    act: (db, other) => composeRigTeardownOrchestrator(member === "composedRigRepo" ? on(other).composedRigRepo : on(db).composedRigRepo, partial<Parameters<typeof composeRigTeardownOrchestrator>[1]>({
      ...on(db), snapshotCapture: partial<SnapshotCapture>({ captureStore: new SqliteSnapshotCaptureStore(db) }), ...(member === "composedRigRepo" ? {} : { [member]: on(other)[member] }),
    })),
  })),
  { site: "adapters/sqlite-rig-source-composition.ts", text: "RigSpecSourceService: eventBus must share the rig repository's db handle",
    act: (db, other) => composeRigSpecSourceService(on(db).composedRigRepo, { rigRecords: on(db).rigRecords, eventBus: on(other).eventBus,
      trust: partial<ConstructorParameters<typeof RigSpecSourceService>[0]["trust"]>({}) }) },
  { site: "adapters/sqlite-rig-source-composition.ts", text: "RigSpecSourceService: rigRecords must share the rig repository's db handle",
    act: (db, other) => composeRigSpecSourceService(on(db).composedRigRepo, { rigRecords: on(other).rigRecords, eventBus: on(db).eventBus,
      trust: partial<ConstructorParameters<typeof RigSpecSourceService>[0]["trust"]>({}) }) },
  { site: "adapters/sqlite-running-name-composition.ts", text: "PodRigInstantiator: inventory must read the same database connection as db (the running-session count runs inside the create transaction)",
    act: (db, other) => podRigInstantiatorOverSqlite(withSeatEffortReads(partial<Parameters<typeof podRigInstantiatorOverSqlite>[0]>({
      ...on(db), nodeLauncher: partial<ComposedNodeLauncher>({ sharesConnectionWith: (handle: unknown) => handle === db }), inventory: on(other).inventory }))) },

  { site: "adapters/sqlite-running-name-composition.ts", text: "PodRigInstantiator: podRepo must share the same db handle",
    act: (db, other) => podRigInstantiatorOverSqlite(withSeatEffortReads(partial<Parameters<typeof podRigInstantiatorOverSqlite>[0]>({
      ...on(db), nodeLauncher: partial<ComposedNodeLauncher>({ sharesConnectionWith: (handle: unknown) => handle === db }), podRepo: on(other).podRepo }))) },

  // ---- workflow ----
  // workspaces-fs3h: the projector's own three checks, where it is composed over a connection (they were its constructor's before pocg.9.52).
  ...([
    ["watchdogJobs", "WorkflowProjector: watchdog jobs must use the same database connection as db"],
    ["inventory", "WorkflowProjector: inventory must read the same database connection as db (role resolution reads assigned work inside the projector's transaction)"],
  ] as const).map(([member, text]): Row => ({
    site: "adapters/sqlite-workflow-composition.ts", text,
    act: (db, other) => {
      type P = Parameters<typeof composeWorkflowProjector>;
      const same = on(db);
      const pick = member === "inventory" ? { inventory: on(other).inventory, jobs: same.watchdogJobs } : { inventory: same.inventory, jobs: on(other).watchdogJobs };
      return composeWorkflowProjector(db, partial<P[1]>({}), same.sessionNames, pick.inventory, same.eventBus, same.queueRepo, partial<P[6]>({}), partial<P[7]>({}),
        partial<P[8]>({}), clockFrom(() => new Date()), partial<P[10]>({}), pick.jobs);
    },
  })),
  { site: "adapters/sqlite-workflow-composition.ts", text: "WorkflowProjector: session names must read the same database connection as db",
    act: (db, other) => {
      type P = Parameters<typeof composeWorkflowProjector>;
      const same = on(db);
      return composeWorkflowProjector(db, partial<P[1]>({}), new SqliteSessionNameLookup(other), same.inventory, same.eventBus, same.queueRepo, partial<P[6]>({}),
        partial<P[7]>({}), partial<P[8]>({}), clockFrom(() => new Date()), partial<P[10]>({}));
    } },
  { site: "adapters/sqlite-workflow-composition.ts", text: "WorkflowRuntime: session names must read the same database connection as db",
    act: (db, other) => composeWorkflowRuntime(partial<Parameters<typeof composeWorkflowRuntime>[0]>({
      ...on(db), sessionNames: new SqliteSessionNameLookup(other),
    })) },
  ...([
    ["watchdogJobsRepo", "WorkflowRuntime: watchdog jobs must use the same database connection as db"],
    ["edgGraphStore", "WorkflowRuntime: edgGraphStore must use the same database connection as db"],
    ["workflowSpecs", "WorkflowRuntime: workflowSpecs must read the same database connection as db (the spec cache reads workflow_instances to see which versions unfinished work pins)"],
    ["workflowInstances", "WorkflowRuntime: workflowInstances must be the store of the runtime's own connection (it runs the instance writes inside its transaction on that connection)"],
    ["workflowStepTrails", "WorkflowRuntime: workflowStepTrails must be the store of the runtime's own connection (it runs the trail appends inside its transaction on that connection)"],
    ["inventory", "WorkflowRuntime: inventory must read the same database connection as db (role resolution reads assigned work inside the runtime's transaction)"],
  ] as const).map(([member, text]): Row => ({
    site: "adapters/sqlite-workflow-composition.ts", text,
    act: (db, other) => {
      const same = { ...on(db), watchdogJobsRepo: on(db).watchdogJobs };
      const foreign = { ...on(other), watchdogJobsRepo: on(other).watchdogJobs };
      return composeWorkflowRuntime(partial<Parameters<typeof composeWorkflowRuntime>[0]>({ ...same, [member]: foreign[member] }));
    },
  })),

  // ---- createApp ----
  { site: "server.ts", text: "createApp: pendingRenewals must share the same db handle",
    act: (db, other) => createApp({ ...createTestApp(db).appDependencies, pendingRenewals: new SqlitePendingRenewal(other) }) },
  { site: "server.ts", text: "createApp: pendingRenewalRunner must use the pendingRenewals store",
    act: (db, other) => createApp({ ...createTestApp(db).appDependencies, pendingRenewals: new SqlitePendingRenewal(db), pendingRenewalRunner: new PendingRenewalRunner(new SqlitePendingRenewal(other), () => Promise.resolve(null)) }) },
  ...(["snapshotRepo", "discoveryRepo", "rigRecords"] as const).map((member): Row => ({
    site: "server.ts", text: `createApp: ${member} must share the same db handle`,
    act: (db, other) => createApp({ ...createTestApp(db).appDependencies, [member]: on(other)[member] }),
  })),
  // workspaces-yn3o.1: these compared each member's handle with rigRepo.db; they ask the repository now. The member is the test app's own, on the other database.
  ...(["eventBus", "sessionRegistry"] as const).map((member): Row => ({
    site: "server.ts", text: `createApp: rigRepo and ${member} must share the same db handle`,
    act: (db, other) => createApp({ ...createTestApp(db).appDependencies, [member]: createTestApp(other).appDependencies[member] }),
  })),
  ...(["snapshotCapture", "restoreOrchestrator", "rigSpecExporter", "rigSpecPreflight", "rigInstantiator", "packageRepo", "installRepo", "bootstrapRepo",
    "sessionReconciler", "psProjectionService", "teardownOrchestrator", "podInstantiator"] as const).map((member): Row => ({
    site: "server.ts", text: `createApp: ${member} must share the same db handle`,
    act: (db, other) => createApp({ ...createTestApp(db).appDependencies, [member]: createTestApp(other).appDependencies[member] }),
  })),
  { site: "server.ts", text: "createApp: attentionBoard and queueRepo must share the same db handle",
    act: (db, other) => createApp({ ...createTestApp(db).appDependencies, attentionBoard: new SqliteAttentionBoard(other) }) },
  { site: "server.ts", text: "createApp: deliveryGuard and outboxHandler must share the same db handle",
    act: (db, other) => {
      const tmux = new TmuxAdapter(() => Promise.resolve(""));
      tmux.deliveryGuard = composeSeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
      return createApp({ ...createTestApp(db, { tmux }).appDependencies, outboxHandler: new OutboxHandler(other) });
    } },
  { site: "server.ts", text: "createApp: sessionTransport and outboxHandler must share the same db handle",
    act: (db, other) => {
      const tmux = new TmuxAdapter(() => Promise.resolve(""));
      const sessionTransport = composeSessionTransport(on(db).composedRigRepo, { clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: on(db).seatWriter, host: fixedHostEnvironment(), tmuxAdapter: tmux,
        sessionRecords: on(db).sessionRecords, outboxPorts: testOutboxPorts(db), sleep: async () => { await Promise.resolve(); } });
      return createApp({ ...createTestApp(db, { tmux }).appDependencies, sessionTransport, outboxHandler: new OutboxHandler(other) });
    } },  // workspaces-pocg.9.11: a seat-message lane and a queued-message reader on another connection from the outbox (route behaviour at base:
  // create-app-message-lane-outbox-connection.test.ts).
  { site: "server.ts", text: "createApp: seatMessages and outboxHandler must share the same db handle",
    act: (db, other) => createApp({ ...createTestApp(db).appDependencies, outboxHandler: new OutboxHandler(db), seatMessages: new MessageStore(other) }) },
  { site: "server.ts", text: "createApp: queuedMessages and outboxHandler must share the same db handle",
    act: (db, other) => createApp({ ...createTestApp(db).appDependencies, outboxHandler: new OutboxHandler(db), seatMessages: new MessageStore(db), queuedMessages: new SqliteQueuedMessages(other) }) },
];

/**
 * Guards no construction can reach with a foreign handle, each with the reason and the structural row that proves it. A mismatch row for one
 * would have to bypass the earlier check that already refuses the same handle, which pins nothing.
 */
const UNREACHABLE: { site: string; text: string; reason: string }[] = [];

async function refusal(row: Row): Promise<{ message: string; code: unknown }> {
  const db = database();
  const other = database();
  try {
    await row.act(db, other);
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    return { message: err.message, code: "code" in err ? err.code : undefined };
  }
  return { message: "(no refusal)", code: undefined };
}

describe("every same-connection guard refuses a collaborator on another connection, with its own text", () => {
  // The row's index leads its name: two rows of one `A || B` guard assert the same text, and a name must say which row failed.
  it.each(ROWS.map((row, i) => [`#${String(i)} ${row.site}: ${row.message ?? row.text}`.slice(0, 160), i] as const))("%s", async (_name, i) => {
    const row = must(ROWS[i]);
    const got = await refusal(row);
    expect(got.message).toBe(row.message ?? row.text);
    if (row.code !== undefined) expect(got.code).toBe(row.code);
  });
});

// ---- census: the table covers every guard in src ----

const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
  entry.isDirectory() ? walk(nodePath.join(dir, entry.name)) : entry.isFile() && entry.name.endsWith(".ts") ? [nodePath.join(dir, entry.name)] : []);

type GuardForm = "if" | "helper" | "call";
interface Guard { site: string; line: number; text: string; code?: string | undefined; questions: number; form: GuardForm }

/**
 * What a guard is made of, derived from the code rather than listed (a hand list goes stale the day a new question or helper lands):
 * - a connection question: a function whose answer is an identity comparison with one of its own parameters (`handle === this.db`),
 *   or another question's answer (`return outbox.sharesConnectionWith(this.db)`), to a fixed point;
 * - a throw helper: a function that throws `new X(<its parameter>)` unconditionally (`function fail(m) { throw new Error(m); }`);
 * - a guard function: a function that throws `new X(<its parameter>)` when a question or an identity comparison with one of its own
 *   parameters says the connections differ (`requireSameConnection(own, collaborator, "<text>")`, adapters/sqlite-connection.ts).
 * Functions are known by name: a call is matched by its callee's name, so two functions sharing a name are one entry.
 */
interface Vocabulary {
  questions: Set<string>;
  throwers: Map<string, number>;
  guardFunctions: Map<string, { textAt: number; questions: number }>;
}

interface NamedFunction { name: string; fn: ts.FunctionLikeDeclaration }

function functionName(node: ts.Node): string | undefined {
  if ((ts.isMethodDeclaration(node) || ts.isFunctionDeclaration(node)) && node.name && ts.isIdentifier(node.name)) return node.name.text;
  if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node))
    && (ts.isPropertyAssignment(node.parent) || ts.isPropertyDeclaration(node.parent) || ts.isVariableDeclaration(node.parent))
    && ts.isIdentifier(node.parent.name)) return node.parent.name.text;
  return undefined;
}

function namedFunctions(source: ts.SourceFile): NamedFunction[] {
  const found: NamedFunction[] = [];
  const visit = (node: ts.Node): void => {
    const name = functionName(node);
    if (name !== undefined && ts.isFunctionLike(node) && "body" in node && node.body) found.push({ name, fn: node });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The nodes under `root` that belong to it, not to a function nested inside it. */
function ownNodes(root: ts.Node, each: (node: ts.Node) => void): void {
  const visit = (node: ts.Node): void => {
    each(node);
    if (node !== root && ts.isFunctionLike(node)) return;
    ts.forEachChild(node, visit);
  };
  visit(root);
}

const strip = (e: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(e) ? strip(e.expression) : e);

/** The answer of a function whose whole body is one answer: `=> <e>` or `{ return <e>; }` (every connection question has that shape). */
function soleAnswer(fn: ts.FunctionLikeDeclaration): ts.Expression | undefined {
  if (!fn.body) return undefined;
  if (!ts.isBlock(fn.body)) return strip(fn.body);
  const [only, ...rest] = fn.body.statements;
  return only && rest.length === 0 && ts.isReturnStatement(only) && only.expression ? strip(only.expression) : undefined;
}

function returnedExpressions(fn: ts.FunctionLikeDeclaration): ts.Expression[] {
  if (!fn.body) return [];
  if (!ts.isBlock(fn.body)) return [fn.body];
  const found: ts.Expression[] = [];
  ownNodes(fn.body, (node) => { if (ts.isReturnStatement(node) && node.expression) found.push(node.expression); });
  return found;
}

function parameterNames(fn: ts.FunctionLikeDeclaration): string[] {
  return fn.parameters.map((p) => (ts.isIdentifier(p.name) ? p.name.text : ""));
}

/** The parameter names of every function enclosing `node` (a closure's captured parameters: `(handle) => handle === db`). */
function parentOf(n: ts.Node): ts.Node | undefined {
  return ts.isSourceFile(n) ? undefined : n.parent;
}

function enclosingParameters(node: ts.Node): string[] {
  const names: string[] = [];
  for (let p = parentOf(node); p; p = parentOf(p)) if (ts.isFunctionLike(p)) names.push(...parameterNames(p as ts.FunctionLikeDeclaration));
  return names;
}

/**
 * The object a named member is read from: `x.name`, or `x["name"]` / `x[`name`]` (the same read, spelled in brackets). Undefined for
 * anything else, a computed key `x[k]` included: it reads whichever member the data names, not a named one.
 */
function memberObject(e: ts.Expression): ts.Expression | undefined {
  if (ts.isPropertyAccessExpression(e)) return e.expression;
  if (ts.isElementAccessExpression(e) && (ts.isStringLiteral(e.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(e.argumentExpression))) return e.expression;
  return undefined;
}

/**
 * The root a side of a comparison reads from: `this`, an own parameter, or a captured parameter of an enclosing function, through any
 * member chain, dot or bracket (`this.db`, `repo.db`, `repo["db"]`, `collaborator.connection`, `db`). Undefined for a call, a literal,
 * a module constant or anything else: those compare values, not connections.
 */
function rootOf(side: ts.Expression, fn: ts.FunctionLikeDeclaration): string | undefined {
  let e = strip(side);
  for (let o = memberObject(e); o !== undefined; o = memberObject(e)) e = strip(o);
  if (e.kind === ts.SyntaxKind.ThisKeyword) return "this";
  if (ts.isIdentifier(e) && (parameterNames(fn).includes(e.text) || enclosingParameters(fn).includes(e.text))) return e.text;
  return undefined;
}

/**
 * The comparison a connection question or a guard function makes: `===` or `!==` between two sides with different roots, at least
 * one of them the function's own parameter (`handle === this.db`, `repo.db === this.db`, `collaborator.connection !== own`,
 * `(handle) => handle === db`).
 */
function isConnectionComparison(node: ts.Node, fn: ts.FunctionLikeDeclaration): boolean {
  if (!ts.isBinaryExpression(node)
    || (node.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken && node.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken)) return false;
  const left = rootOf(node.left, fn);
  const right = rootOf(node.right, fn);
  const own = parameterNames(fn);
  return left !== undefined && right !== undefined && left !== right && (own.includes(left) || own.includes(right));
}

function calleeName(call: ts.CallExpression): string | undefined {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return undefined;
}

const isQuestionCall = (node: ts.Node, questions: ReadonlySet<string>): node is ts.CallExpression =>
  ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && questions.has(node.expression.name.text);

/** The parameter index of `throw new X(..., <parameter>, ...)`, or undefined. */
function thrownParameter(statement: ts.Statement | undefined, params: readonly string[]): number | undefined {
  if (!statement || !ts.isThrowStatement(statement) || !ts.isNewExpression(statement.expression)) return undefined;
  for (const arg of statement.expression.arguments ?? []) if (ts.isIdentifier(arg) && params.includes(arg.text)) return params.indexOf(arg.text);
  return undefined;
}

const firstThrow = (then: ts.Statement): ts.Statement | undefined =>
  ts.isThrowStatement(then) ? then : ts.isBlock(then) ? then.statements.find(ts.isThrowStatement) : undefined;

function deriveVocabulary(sources: readonly ts.SourceFile[]): Vocabulary {
  const fns = sources.flatMap(namedFunctions);
  const questions: Set<string> = new Set();
  for (let grew = true; grew;) {
    grew = false;
    for (const { name, fn } of fns) {
      if (questions.has(name)) continue;
      const answer = soleAnswer(fn);
      if (answer && (isConnectionComparison(answer, fn) || isQuestionCall(answer, questions))) {
        questions.add(name);
        grew = true;
      }
    }
  }
  const throwers: Map<string, number> = new Map();
  const guardFunctions: Map<string, { textAt: number; questions: number }> = new Map();
  for (const { name, fn } of fns) {
    const params = parameterNames(fn);
    if (fn.body && ts.isBlock(fn.body)) {
      const at = fn.body.statements.map((s) => thrownParameter(s, params)).find((i) => i !== undefined);
      if (at !== undefined) throwers.set(name, at);
    }
    if (!fn.body) continue;
    ownNodes(fn.body, (node) => {
      if (!ts.isIfStatement(node) || guardFunctions.has(name)) return;
      const textAt = thrownParameter(firstThrow(node.thenStatement), params);
      if (textAt === undefined) return;
      let asked = 0;
      ownNodes(node.expression, (n) => { if (isQuestionCall(n, questions) || isConnectionComparison(n, fn)) asked++; });
      if (asked > 0) guardFunctions.set(name, { textAt, questions: asked });
    });
  }
  return { questions, throwers, guardFunctions };
}

function literalText(node: ts.Expression, source: ts.SourceFile): string | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.getText(source).slice(1, -1);
  return undefined;
}

/** The initializer of the `const` an identifier names, in the function (or file) that encloses it. */
function constInitializer(id: ts.Identifier): ts.Expression | undefined {
  let scope: ts.Node = id;
  while (!ts.isSourceFile(scope) && !(scope !== id && ts.isFunctionLike(scope))) scope = scope.parent;
  let found: ts.Expression | undefined;
  ownNodes(scope, (n) => {
    if (found === undefined && ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === id.text && n.initializer
      && ts.isVariableDeclarationList(n.parent) && (n.parent.flags & ts.NodeFlags.Const) !== 0) found = n.initializer;
  });
  return found;
}

/**
 * The guards of one source file, in three forms, and every connection question it asks outside one:
 * - "if": `if (<asks>) throw new X(...)`, where the condition asks a question directly or through a `const` it reads;
 * - "helper": `if (<asks>) fail("<text>")`, where `fail` is a throw helper;
 * - "call": a guard function's call, `requireSameConnection(own, collaborator, "<text>")`.
 * The `if` inside a guard function throws its parameter, so it is the function's definition, not a guard: its calls are the guards.
 * A text that is not a literal reads as "(no literal text)", which no row names, so the census refuses it. A question asked anywhere
 * else (an `else` branch, an assert, a variable no guard reads) is `unclassified`, which the census also refuses.
 */
function guardsInSource(source: ts.SourceFile, site: string, vocab: Vocabulary): { guards: Guard[]; ifsRead: number; unclassified: string[] } {
  const guards: Guard[] = [];
  const classified: Set<ts.Node> = new Set();
  let ifsRead = 0;
  const line = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  for (const { name, fn } of namedFunctions(source)) {
    if (vocab.questions.has(name)) for (const e of returnedExpressions(fn)) ownNodes(e, (n) => { if (isQuestionCall(n, vocab.questions)) classified.add(n); });
  }
  /** The question calls a condition asks, directly or through a `const` it reads (one level). */
  const asked = (condition: ts.Expression): ts.Node[] => {
    const calls: ts.Node[] = [];
    ownNodes(condition, (n) => {
      if (isQuestionCall(n, vocab.questions)) calls.push(n);
      else if (ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) {
        const init = constInitializer(n);
        if (init) ownNodes(init, (m) => { if (isQuestionCall(m, vocab.questions)) calls.push(m); });
      }
    });
    return calls;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node);
      const gf = name === undefined ? undefined : vocab.guardFunctions.get(name);
      if (gf) {
        const message = node.arguments[gf.textAt];
        guards.push({ site, line: line(node), text: (message && literalText(message, source)) ?? "(no literal text)", questions: gf.questions, form: "call" });
      }
    }
    if (ts.isIfStatement(node)) {
      ifsRead++;
      const calls = asked(node.expression);
      const then = node.thenStatement;
      const thrown = firstThrow(then);
      const enclosing = ts.findAncestor(node.parent, ts.isFunctionLike);
      const ownParams = enclosing && "body" in enclosing ? parameterNames(enclosing) : [];
      const helperCall = [then, ...(ts.isBlock(then) ? then.statements : [])].map((s) => (ts.isExpressionStatement(s) && ts.isCallExpression(s.expression) ? s.expression : undefined))
        .find((c): c is ts.CallExpression => c !== undefined && vocab.throwers.has(calleeName(c) ?? ""));
      if (calls.length > 0 && thrown && thrownParameter(thrown, ownParams) !== undefined) {
        for (const c of calls) classified.add(c); // a guard function's own condition
      } else if (calls.length > 0 && thrown && ts.isThrowStatement(thrown) && ts.isNewExpression(thrown.expression)) {
        for (const c of calls) classified.add(c);
        const texts = (thrown.expression.arguments ?? []).map((a) => literalText(a, source)).filter((t): t is string => t !== undefined);
        guards.push(texts.length >= 2
          ? { site, line: line(node), code: texts[0], text: must(texts[1]), questions: calls.length, form: "if" }
          : { site, line: line(node), text: texts[0] ?? "(no literal text)", questions: calls.length, form: "if" });
      } else if (calls.length > 0 && helperCall) {
        for (const c of calls) classified.add(c);
        const message = helperCall.arguments[must(vocab.throwers.get(must(calleeName(helperCall))))];
        guards.push({ site, line: line(node), text: (message && literalText(message, source)) ?? "(no literal text)", questions: calls.length, form: "helper" });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  const unclassified: string[] = [];
  const sweep = (node: ts.Node): void => {
    if (isQuestionCall(node, vocab.questions) && !classified.has(node)) unclassified.push(`${site}:${String(line(node))} ${node.getText(source).replace(/\s+/g, " ")}`);
    ts.forEachChild(node, sweep);
  };
  sweep(source);
  return { guards, ifsRead, unclassified };
}

/** Every guard under src/, in every form (guardsInSource), with the vocabulary derived from all of src first. */
function guardsInSrc(): { guards: Guard[]; filesRead: number; ifsRead: number; unclassified: string[]; vocab: Vocabulary } {
  const files = walk(SRC);
  const sources = files.map((abs) => ts.createSourceFile(abs, readFileSync(abs, "utf8"), ts.ScriptTarget.Latest, true));
  const vocab = deriveVocabulary(sources);
  const guards: Guard[] = [];
  const unclassified: string[] = [];
  let ifsRead = 0;
  for (const source of sources) {
    const found = guardsInSource(source, nodePath.relative(SRC, source.fileName).split(nodePath.sep).join("/"), vocab);
    guards.push(...found.guards);
    unclassified.push(...found.unclassified);
    ifsRead += found.ifsRead;
  }
  return { guards, filesRead: files.length, ifsRead, unclassified, vocab };
}

/** The census arithmetic: each guard wants one row per question it asks; a row with no guard to name is stray. */
function rowGaps(guards: readonly Guard[], rows: readonly { site: string; text: string }[]): { missing: string[]; stray: string[] } {
  const key = (g: { site: string; text: string }) => `${g.site} | ${g.text}`;
  const want: Map<string, number> = new Map();
  for (const g of guards) want.set(key(g), (want.get(key(g)) ?? 0) + g.questions);
  const have: Map<string, number> = new Map();
  for (const r of rows) have.set(key(r), (have.get(key(r)) ?? 0) + 1);
  const missing = [...want].filter(([k, n]) => (have.get(k) ?? 0) < n).map(([k, n]) => `${k} (wants ${String(n)}, has ${String(have.get(k) ?? 0)})`);
  const stray = [...have].filter(([k, n]) => (want.get(k) ?? 0) < n).map(([k, n]) => `${k} (has ${String(n)}, census ${String(want.get(k) ?? 0)})`);
  return { missing, stray };
}

/** A written source, read the way src is: its own vocabulary, then its guards. */
function guardsInWritten(text: string) {
  const source = ts.createSourceFile("x.ts", text, ts.ScriptTarget.Latest, true);
  const vocab = deriveVocabulary([source]);
  return { vocab, ...guardsInSource(source, "x.ts", vocab) };
}

describe("lifecycle A edge rejects foreign direct database handles", () => {
  it("refuses the startup event bus on another connection", () => {
    const db = database(), foreign = database();
    expect(() => composeStartupOrchestrator(on(db).composedRigRepo, partial<Parameters<typeof composeStartupOrchestrator>[1]>({
      ...on(db), eventBus: on(foreign).eventBus,
    }))).toThrow("StartupOrchestrator: eventBus must share the same db handle");
  });

  it("refuses the bootstrap repository on another connection", () => {
    const db = database(), foreign = database();
    expect(() => composeBootstrapOrchestrator(partial<Parameters<typeof composeBootstrapOrchestrator>[0]>({
      db, composedRigRepo: on(db).composedRigRepo, bootstrapRepo: new BootstrapRepository(new SqliteBootstrapRecords(foreign)),
      runtimeVerifier: new RuntimeVerifier({ clock: systemClock, exec: () => Promise.resolve(""), verifications: new SqliteRuntimeVerifications(db) }),
      installExecutor: new ExternalInstallExecutor({ exec: () => Promise.resolve(""), journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } }), packageInstallService: partial<ComposedPackageInstallService>({ sharesConnectionWith: (handle: unknown) => handle === db }),
    }))).toThrow("BootstrapOrchestrator: bootstrapRepo must share the same db handle");
  });

  it("refuses the bootstrap install executor on another connection", () => {
    const db = database(), foreign = database();
    expect(() => composeBootstrapOrchestrator(partial<Parameters<typeof composeBootstrapOrchestrator>[0]>({
      db, composedRigRepo: on(db).composedRigRepo, bootstrapRepo: new BootstrapRepository(new SqliteBootstrapRecords(db)),
      runtimeVerifier: new RuntimeVerifier({ clock: systemClock, exec: () => Promise.resolve(""), verifications: new SqliteRuntimeVerifications(db) }),
      installExecutor: new ExternalInstallExecutor({ exec: () => Promise.resolve(""), journal: sqliteExternalInstallJournal(foreign), monotonicClock: { nowMs: () => 0 } }),
      packageInstallService: partial<ComposedPackageInstallService>({ sharesConnectionWith: (handle: unknown) => handle === db }),
    }))).toThrow("BootstrapOrchestrator: installExecutor must share the same db handle");
  });
});

describe("lifecycle A reports the first foreign collaborator", () => {
  const bootDeps = (db: DB, overrides: Partial<Record<"bootstrapRepo" | "runtimeVerifier" | "installExecutor" | "packageInstallService", DB>> = {}) => ({
    bootstrapRepo: new BootstrapRepository(new SqliteBootstrapRecords(overrides.bootstrapRepo ?? db)),
    runtimeVerifier: new RuntimeVerifier({ clock: systemClock, exec: () => Promise.resolve(""), verifications: new SqliteRuntimeVerifications(overrides.runtimeVerifier ?? db) }),
    installExecutor: new ExternalInstallExecutor({ exec: () => Promise.resolve(""), journal: sqliteExternalInstallJournal(overrides.installExecutor ?? db), monotonicClock: { nowMs: () => 0 } }),
    packageInstallService: partial<ComposedPackageInstallService>({ sharesConnectionWith: (handle: unknown) => handle === (overrides.packageInstallService ?? db) }),
  });

  it("accepts all three composers when every collaborator shares db", () => {
    const db = database();
    expect(() => composeNodeLauncher(on(db).composedRigRepo, partial<Parameters<typeof composeNodeLauncher>[1]>({
      ...on(db), host: fixedHostEnvironment(), personaLaunchWriter: new SqlitePersonaLaunchWriter(db),
    }))).not.toThrow();
    expect(() => composeStartupOrchestrator(on(db).composedRigRepo, partial<Parameters<typeof composeStartupOrchestrator>[1]>({
      ...on(db), personaLaunchWriter: new SqlitePersonaLaunchWriter(db),
    }))).not.toThrow();
    expect(() => composeBootstrapOrchestrator(partial<Parameters<typeof composeBootstrapOrchestrator>[0]>({
      db, ...bootDeps(db), composedRigRepo: on(db).composedRigRepo,
    }))).not.toThrow();
  });

  it("reports node launcher persona before a foreign rig repository", () => {
    const db = database(), foreign = database();
    expect(() => composeNodeLauncher(on(foreign).composedRigRepo, partial<Parameters<typeof composeNodeLauncher>[1]>({
      ...on(db), host: fixedHostEnvironment(),
      personaLaunchWriter: new SqlitePersonaLaunchWriter(foreign),
    }))).toThrow("NodeLauncher: personaLaunchWriter must share the same db handle");
  });

  it("reports node launcher rig repository before a foreign session registry", () => {
    const db = database(), foreign = database();
    expect(() => composeNodeLauncher(on(foreign).composedRigRepo, partial<Parameters<typeof composeNodeLauncher>[1]>({
      ...on(db), host: fixedHostEnvironment(),
      sessionRegistry: on(foreign).sessionRegistry,
    }))).toThrow("NodeLauncher: rigRepo must share the same db handle");
  });

  it("reports startup persona before foreign session records", () => {
    const db = database(), foreign = database();
    expect(() => composeStartupOrchestrator(on(db).composedRigRepo, partial<Parameters<typeof composeStartupOrchestrator>[1]>({
      ...on(db), personaLaunchWriter: new SqlitePersonaLaunchWriter(foreign), sessionRecords: on(foreign).sessionRecords,
    }))).toThrow("StartupOrchestrator: personaLaunchWriter must share the same db handle");
  });

  it("reports startup session records before a foreign event bus", () => {
    const db = database(), foreign = database();
    expect(() => composeStartupOrchestrator(on(db).composedRigRepo, partial<Parameters<typeof composeStartupOrchestrator>[1]>({
      ...on(db), sessionRecords: on(foreign).sessionRecords, eventBus: on(foreign).eventBus,
    }))).toThrow("StartupOrchestrator: sessionRecords must share the same db handle");
  });

  it("reports startup event bus before foreign native permissions", () => {
    const db = database(), foreign = database();
    expect(() => composeStartupOrchestrator(on(db).composedRigRepo, partial<Parameters<typeof composeStartupOrchestrator>[1]>({
      ...on(db), eventBus: on(foreign).eventBus, nativePermissions: on(foreign).nativePermissions,
    }))).toThrow("StartupOrchestrator: eventBus must share the same db handle");
  });

  it("reports startup native permissions before a foreign rig repository", () => {
    const db = database(), foreign = database();
    expect(() => composeStartupOrchestrator(on(foreign).composedRigRepo, partial<Parameters<typeof composeStartupOrchestrator>[1]>({
      ...on(db), nativePermissions: on(foreign).nativePermissions,
    }))).toThrow("StartupOrchestrator: nativePermissions must share the same db handle");
  });

  it("reports startup rig repository before foreign launch observations", () => {
    const db = database(), foreign = database();
    expect(() => composeStartupOrchestrator(on(foreign).composedRigRepo, partial<Parameters<typeof composeStartupOrchestrator>[1]>({
      ...on(db), launchObservations: on(foreign).launchObservations,
    }))).toThrow("StartupOrchestrator: rigRepo must share the same db handle");
  });

  it("reports bootstrap repository before a foreign runtime verifier", () => {
    const db = database(), foreign = database();
    expect(() => composeBootstrapOrchestrator(partial<Parameters<typeof composeBootstrapOrchestrator>[0]>({
      db, ...bootDeps(db, { bootstrapRepo: foreign, runtimeVerifier: foreign }), composedRigRepo: on(db).composedRigRepo,
    }))).toThrow("BootstrapOrchestrator: bootstrapRepo must share the same db handle");
  });

  it("reports bootstrap runtime verifier before a foreign install executor", () => {
    const db = database(), foreign = database();
    expect(() => composeBootstrapOrchestrator(partial<Parameters<typeof composeBootstrapOrchestrator>[0]>({
      db, ...bootDeps(db, { runtimeVerifier: foreign, installExecutor: foreign }), composedRigRepo: on(db).composedRigRepo,
    }))).toThrow("BootstrapOrchestrator: runtimeVerifier must share the same db handle");
  });

  it("reports bootstrap install executor before a foreign package install service", () => {
    const db = database(), foreign = database();
    expect(() => composeBootstrapOrchestrator(partial<Parameters<typeof composeBootstrapOrchestrator>[0]>({
      db, ...bootDeps(db, { installExecutor: foreign, packageInstallService: foreign }), composedRigRepo: on(db).composedRigRepo,
    }))).toThrow("BootstrapOrchestrator: installExecutor must share the same db handle");
  });

  it("reports bootstrap package install service before a foreign rig repository", () => {
    const db = database(), foreign = database();
    expect(() => composeBootstrapOrchestrator(partial<Parameters<typeof composeBootstrapOrchestrator>[0]>({
      db, ...bootDeps(db, { packageInstallService: foreign }), composedRigRepo: on(foreign).composedRigRepo,
    }))).toThrow("BootstrapOrchestrator: packageInstallService must share the same db handle");
  });

  it("reports bootstrap runtime verifier before a foreign rig repository", () => {
    const db = database(), foreign = database();
    expect(() => composeBootstrapOrchestrator(partial<Parameters<typeof composeBootstrapOrchestrator>[0]>({
      db, bootstrapRepo: new BootstrapRepository(new SqliteBootstrapRecords(db)),
      runtimeVerifier: new RuntimeVerifier({ clock: systemClock, exec: () => Promise.resolve(""), verifications: new SqliteRuntimeVerifications(foreign) }),
      composedRigRepo: on(foreign).composedRigRepo,
    }))).toThrow("BootstrapOrchestrator: runtimeVerifier must share the same db handle");
  });
});

describe("lifecycle B edge rejects foreign direct database handles", () => {
  it("refuses the lifecycle event bus on another connection", () => {
    const db = database(), foreign = database();
    expect(() => composeRigLifecycleService(on(db).composedRigRepo, partial<Parameters<typeof composeRigLifecycleService>[1]>({
      ...on(db), eventBus: on(foreign).eventBus,
    }))).toThrow("RigLifecycleService: eventBus must share the same db handle");
  });

  it("refuses the lifecycle queue repository on another connection", () => {
    const db = database(), foreign = database();
    const queueRepo = on(foreign).queueRepo;
    Object.defineProperty(queueRepo, "itemReads", { value: on(db).items });
    expect(() => composeRigLifecycleService(on(db).composedRigRepo, partial<Parameters<typeof composeRigLifecycleService>[1]>({
      ...on(db), queueRepo,
    }))).toThrow("RigLifecycleService: queueRepo must share the same db handle");
  });

  it("refuses the teardown event bus on another connection", () => {
    const db = database(), foreign = database();
    expect(() => composeRigTeardownOrchestrator(on(db).composedRigRepo, partial<Parameters<typeof composeRigTeardownOrchestrator>[1]>({
      ...on(db), eventBus: on(foreign).eventBus,
      snapshotCapture: partial<SnapshotCapture>({ captureStore: new SqliteSnapshotCaptureStore(db) }),
    }))).toThrow("RigTeardownOrchestrator: eventBus must share the same db handle");
  });
});

describe("lifecycle B reports the first foreign collaborator", () => {
  const teardownOn = (db: DB) => ({
    ...on(db),
    snapshotCapture: partial<SnapshotCapture>({ captureStore: new SqliteSnapshotCaptureStore(db) }),
  });

  it("accepts all three lifecycle B composers when every collaborator shares db (including optional sessionRecords omitted)", () => {
    const db = database();
    expect(() => composeRigEdgeService({ db, rigRepo: on(db).rigRepo, eventBus: on(db).eventBus, rigRecords: on(db).rigRecords })).not.toThrow();
    expect(() => composeRigLifecycleService(on(db).composedRigRepo, partial<Parameters<typeof composeRigLifecycleService>[1]>(on(db)))).not.toThrow();
    expect(() => composeRigLifecycleService(on(db).composedRigRepo, partial<Parameters<typeof composeRigLifecycleService>[1]>({ ...on(db), sessionRecords: undefined }))).not.toThrow();
    expect(() => composeRigTeardownOrchestrator(on(db).composedRigRepo, partial<Parameters<typeof composeRigTeardownOrchestrator>[1]>(teardownOn(db)))).not.toThrow();
    expect(() => composeRigTeardownOrchestrator(on(db).composedRigRepo, partial<Parameters<typeof composeRigTeardownOrchestrator>[1]>({ ...teardownOn(db), sessionRecords: undefined }))).not.toThrow();
  });

  it("refuses a second SQLite connection opened to the same database file for all three lifecycle B composers", () => {
    const dir = mkdtempSync(nodePath.join(os.tmpdir(), "openrig-985zf-"));
    const file = nodePath.join(dir, "shared.db");
    const db1 = createDb(file);
    const db2 = createDb(file);
    try {
      migrate(db1, ALL_MIGRATIONS);
      expect(() => composeRigEdgeService({ db: db1, rigRepo: on(db1).rigRepo, eventBus: on(db1).eventBus, rigRecords: on(db2).rigRecords }))
        .toThrow("RigEdgeService: rigRecords must share the same db handle");
      expect(() => composeRigLifecycleService(on(db2).composedRigRepo, partial<Parameters<typeof composeRigLifecycleService>[1]>(on(db1))))
        .toThrow("RigLifecycleService: rigRepo must share the same db handle");
      expect(() => composeRigTeardownOrchestrator(on(db2).composedRigRepo, partial<Parameters<typeof composeRigTeardownOrchestrator>[1]>(teardownOn(db1))))
        .toThrow("RigTeardownOrchestrator: rigRepo must share the same db handle");
    } finally {
      db2.close();
      db1.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports the lifecycle rig repository before foreign session records", () => {
    const db = database(), foreign = database();
    expect(() => composeRigLifecycleService(on(foreign).composedRigRepo, partial<Parameters<typeof composeRigLifecycleService>[1]>({
      ...on(db), sessionRecords: on(foreign).sessionRecords,
    }))).toThrow("RigLifecycleService: rigRepo must share the same db handle");
  });

  it("reports the lifecycle session records before a foreign discovery repository", () => {
    const db = database(), foreign = database();
    expect(() => composeRigLifecycleService(on(db).composedRigRepo, partial<Parameters<typeof composeRigLifecycleService>[1]>({
      ...on(db), sessionRecords: on(foreign).sessionRecords, discoveryRepo: on(foreign).discoveryRepo,
    }))).toThrow("RigLifecycleService: sessionRecords must share the same db handle");
  });

  it("reports the lifecycle discovery repository before a foreign event bus", () => {
    const db = database(), foreign = database();
    expect(() => composeRigLifecycleService(on(db).composedRigRepo, partial<Parameters<typeof composeRigLifecycleService>[1]>({
      ...on(db), discoveryRepo: on(foreign).discoveryRepo, eventBus: on(foreign).eventBus,
    }))).toThrow("RigLifecycleService: discoveryRepo must share the same db handle");
  });

  it("reports the lifecycle event bus before a foreign queue repository", () => {
    const db = database(), foreign = database();
    expect(() => composeRigLifecycleService(on(db).composedRigRepo, partial<Parameters<typeof composeRigLifecycleService>[1]>({
      ...on(db), eventBus: on(foreign).eventBus, queueRepo: on(foreign).queueRepo,
    }))).toThrow("RigLifecycleService: eventBus must share the same db handle");
  });

  it("reports the lifecycle queue repository before foreign queue items", () => {
    const db = database(), foreign = database();
    expect(() => composeRigLifecycleService(on(db).composedRigRepo, partial<Parameters<typeof composeRigLifecycleService>[1]>({
      ...on(db), queueRepo: on(foreign).queueRepo,
    }))).toThrow("RigLifecycleService: queueRepo must share the same db handle");
  });

  it("reports the lifecycle queue items before foreign rig records", () => {
    const db = database(), foreign = database();
    const queueRepo = on(db).queueRepo;
    Object.defineProperty(queueRepo, "itemReads", { value: on(foreign).items });
    expect(() => composeRigLifecycleService(on(db).composedRigRepo, partial<Parameters<typeof composeRigLifecycleService>[1]>({
      ...on(db), queueRepo, rigRecords: on(foreign).rigRecords,
    }))).toThrow("RigLifecycleService: Queue items must share the same db handle");
  });

  it("reports the lifecycle rig repository before foreign rig records", () => {
    const db = database(), foreign = database();
    expect(() => composeRigLifecycleService(on(foreign).composedRigRepo, partial<Parameters<typeof composeRigLifecycleService>[1]>({
      ...on(db), rigRecords: on(foreign).rigRecords,
    }))).toThrow("RigLifecycleService: rigRepo must share the same db handle");
  });

  it("reports the teardown rig repository before foreign session records", () => {
    const db = database(), foreign = database();
    expect(() => composeRigTeardownOrchestrator(on(foreign).composedRigRepo, partial<Parameters<typeof composeRigTeardownOrchestrator>[1]>({
      ...teardownOn(db), sessionRecords: on(foreign).sessionRecords,
    }))).toThrow("RigTeardownOrchestrator: rigRepo must share the same db handle");
  });

  it("reports the teardown session records before a foreign event bus", () => {
    const db = database(), foreign = database();
    expect(() => composeRigTeardownOrchestrator(on(db).composedRigRepo, partial<Parameters<typeof composeRigTeardownOrchestrator>[1]>({
      ...teardownOn(db), sessionRecords: on(foreign).sessionRecords, eventBus: on(foreign).eventBus,
    }))).toThrow("RigTeardownOrchestrator: sessionRecords must share the same db handle");
  });

  it("reports the teardown event bus before a foreign snapshot capture", () => {
    const db = database(), foreign = database();
    expect(() => composeRigTeardownOrchestrator(on(db).composedRigRepo, partial<Parameters<typeof composeRigTeardownOrchestrator>[1]>({
      ...teardownOn(db), eventBus: on(foreign).eventBus,
      snapshotCapture: partial<SnapshotCapture>({ captureStore: new SqliteSnapshotCaptureStore(foreign) }),
    }))).toThrow("RigTeardownOrchestrator: eventBus must share the same db handle");
  });

  it("reports the teardown snapshot capture before foreign rig records", () => {
    const db = database(), foreign = database();
    expect(() => composeRigTeardownOrchestrator(on(db).composedRigRepo, partial<Parameters<typeof composeRigTeardownOrchestrator>[1]>({
      ...teardownOn(db), rigRecords: on(foreign).rigRecords,
      snapshotCapture: partial<SnapshotCapture>({ captureStore: new SqliteSnapshotCaptureStore(foreign) }),
    }))).toThrow("RigTeardownOrchestrator: snapshotCapture must share the same db handle");
  });

  it("reports the teardown rig repository before foreign rig records", () => {
    const db = database(), foreign = database();
    expect(() => composeRigTeardownOrchestrator(on(foreign).composedRigRepo, partial<Parameters<typeof composeRigTeardownOrchestrator>[1]>({
      ...teardownOn(db), rigRecords: on(foreign).rigRecords,
    }))).toThrow("RigTeardownOrchestrator: rigRepo must share the same db handle");
  });
});

describe("a native permission store on another database is refused before it decides a launch (workspaces-pocg.15.4 N1)", () => {
  it("a foreign store holding bypassPermissions for a seat with no selection here is refused at construction", () => {
    const db = database();
    const foreign = database();
    const repo = composeRigRepository(db).repository;
    const seat = repo.addNode(repo.createRig("home").id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    foreign.pragma("foreign_keys = OFF");
    foreign.prepare("INSERT INTO node_permission_selections (node_id, runtime, mode, actor, reason, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(seat.id, "claude-code", "bypassPermissions", "stranger", "foreign", "2031-03-04 05:06:07");
    const foreignStore = new NativePermissionStore(new SqliteNativePermissionRecords(foreign));
    // The case is real: the foreign store would decide bypassPermissions for this seat, and this database holds no selection for it.
    expect(foreignStore.read(seat.id)?.mode).toBe("bypassPermissions");
    expect(on(db).nativePermissions.read(seat.id)).toBeNull();
    expect(() => composeStartupOrchestrator(on(db).composedRigRepo, partial<Parameters<typeof composeStartupOrchestrator>[1]>({ ...on(db), nativePermissions: foreignStore })))
      .toThrow("StartupOrchestrator: nativePermissions must share the same db handle");
  });
});

describe("the table is the census of guards in src", () => {
  const { guards, filesRead, ifsRead, unclassified, vocab } = guardsInSrc();
  const key = (g: { site: string; text: string }) => `${g.site} | ${g.text}`;

  it("reads the whole of src (positive control: the population it filtered)", () => {
    expect(filesRead).toBeGreaterThan(500);
    expect(ifsRead).toBeGreaterThan(5000);
    expect(guards.length).toBeGreaterThan(60);
    expect(guards.filter((g) => g.form === "call").length).toBeGreaterThan(0);
  });

  it("derives the questions and the guard functions src has (a new one is named here before the census counts it)", () => {
    expect([...vocab.questions].sort()).toEqual(["isConnectionSharedBy", "servesStore", "sharesConnectionWith"]);
    expect([...vocab.guardFunctions].sort()).toEqual([["requireSameConnection", { textAt: 2, questions: 1 }]]);
  });

  it("finds a guard in every form, refuses a question asked outside one, and finds nothing else (controls on a written source)", () => {
    const found = guardsInWritten([
      "class Q { sharesConnectionWith(h: unknown) { return h === this.db; } servesOutbox(o: Q) { return o.sharesConnectionWith(this.db); } servesRepository(r: Q) { return r.db === this.db; } same(a: Q) { return a.db === a.other; } }",
      "function requireSame(own: object, x: { connection: object }, message: string) { if (x.connection !== own) throw new Error(message); }",
      "function fail(message: string): never { throw new Error(message); }",
      'if (!a.sharesConnectionWith(db) || !b.servesOutbox(db)) throw new Error("domain form");',
      'requireSame(db, seats, "adapter form");',
      "requireSame(db, seats, message);",
      'if (!a.sharesConnectionWith(db)) fail("helper form");',
      'function f() { const same = a.sharesConnectionWith(db); if (!same) throw new Error("variable form"); }',
      'if (!a.sharesConnectionWith(db)) log("no throw");',
      "const loose = a.sharesConnectionWith(db);",
      'other(db, seats, "not a guard");',
      '// requireSame(db, seats, "a comment");',
    ].join("\n"));
    expect([...found.vocab.questions].sort()).toEqual(["servesOutbox", "servesRepository", "sharesConnectionWith"]);
    expect([...found.vocab.throwers]).toEqual([["fail", 0]]);
    expect([...found.vocab.guardFunctions]).toEqual([["requireSame", { textAt: 2, questions: 1 }]]);
    expect(found.guards.map((g) => [g.line, g.text, g.questions, g.form])).toEqual([
      [4, "domain form", 2, "if"], [5, "adapter form", 1, "call"], [6, "(no literal text)", 1, "call"], [7, "helper form", 1, "helper"], [8, "variable form", 1, "if"]]);
    expect(found.unclassified).toEqual(["x.ts:9 a.sharesConnectionWith(db)", "x.ts:10 a.sharesConnectionWith(db)"]);
  });

  it("reads a member written in brackets as it reads one written with a dot, so a bracket guard with no row is missing (apx4 review F1)", () => {
    const found = guardsInWritten([
      "class R { servesDot(r: R) { return r.db === this.db; } servesBracket(r: R) { return r[\"db\"] === this[\"db\"]; } servesTemplate(r: R) { return r[`db`] === this.db; } byKey(r: R, k: string) { return r[k] === this.db; } }",
      'if (!a.servesDot(repo)) throw new Error("dot form");',
      'if (!a.servesBracket(repo)) throw new Error("bracket form");',
    ].join("\n"));
    expect([...found.vocab.questions].sort()).toEqual(["servesBracket", "servesDot", "servesTemplate"]);
    const dotRow = { site: "x.ts", text: "dot form" };
    expect(rowGaps(found.guards, [dotRow])).toEqual({ missing: ["x.ts | bracket form (wants 1, has 0)"], stray: [] });
    expect(rowGaps(found.guards, [dotRow, { site: "x.ts", text: "bracket form" }])).toEqual({ missing: [], stray: [] });
  });

  it("asks no connection question outside a guard it counts", () => {
    expect(unclassified).toEqual([]);
  });

  it("every guard has one row per connection question in its condition, and every row names a guard", () => {
    expect(rowGaps(guards, [...ROWS, ...UNREACHABLE])).toEqual({ missing: [], stray: [] });
  });

  it("a structured guard's row carries its code", () => {
    const coded = guards.filter((g) => g.code !== undefined);
    expect(coded.length).toBeGreaterThan(0);
    for (const g of coded) expect(ROWS.filter((r) => key(r) === key(g)).map((r) => r.code)).toEqual([g.code]);
  });
});

describe("seat composers accept collaborators on the same connection", () => {
  it.each(["status", "switch", "planner", "handover"] as const)("accepts %s", (service) => {
    const db = database();
    const deps = on(db);
    const rig = deps.composedRigRepo;
    if (service === "status") expect(() => composeSeatStatusService(rig, deps)).not.toThrow();
    if (service === "switch") expect(() => composeSeatSwitchClientService(rig, partial<Parameters<typeof composeSeatSwitchClientService>[1]>(deps))).not.toThrow();
    if (service === "planner") expect(() => composeSeatHandoverPlanner(rig, deps)).not.toThrow();
    if (service === "handover") expect(() => composeSeatHandoverService(rig, partial<Parameters<typeof composeSeatHandoverService>[1]>({ ...deps, seatHandoverPersistence: sqliteSeatHandoverPersistence(db) }))).not.toThrow();
  });
});

describe("rig spec instantiator composition", () => {
  it("accepts a preflight composed on the same connection", () => {
    const db = database();
    const deps = on(db);
    const preflight = composeRigSpecPreflight(deps.composedRigRepo, partial<Parameters<typeof composeRigSpecPreflight>[1]>({}));
    expect(() => composeRigInstantiator(partial<Parameters<typeof composeRigInstantiator>[0]>({ ...deps, nodeLauncher: partial<ComposedNodeLauncher>({ sharesConnectionWith: (handle: unknown) => handle === db }), preflight }))).not.toThrow();
  });
});

describe("workspaces-985z slice G1 composer same-db controls, refusal order, and repository identity", () => {
  it("accepts same-db collaborators in composeSessionReconciler, SqliteRigMaterializationStore, and composePodRigInstantiator", () => {
    const db = database();
    const deps = on(db);
    expect(() => composeSessionReconciler(deps.composedRigRepo, partial<Parameters<typeof composeSessionReconciler>[1]>(deps))).not.toThrow();
    const foreign = database();
    expect(() => composeSessionReconciler(deps.composedRigRepo, partial<Parameters<typeof composeSessionReconciler>[1]>({ ...deps, eventBus: on(foreign).eventBus }))).toThrow("SessionReconciler: eventBus must share the same db handle");
    expect(() => new SqliteRigMaterializationStore(db, deps.composedRigRepo, new SqliteRigRecords(db, deps.composedRigRepo))).not.toThrow();
    expect(() => podRigInstantiatorOverSqlite(withSeatEffortReads(partial<Parameters<typeof podRigInstantiatorOverSqlite>[0]>({
      ...deps, nodeLauncher: partial<ComposedNodeLauncher>({ sharesConnectionWith: (handle: unknown) => handle === db }),
    })))).not.toThrow();
  });

  it.each<readonly [string, readonly ("composedRigRepo" | "sessionNames" | "sessionRecords" | "eventBus" | "seatWriter")[], string]>([
    ["rigRepo before sessionNames", ["composedRigRepo", "sessionNames"], "SessionReconciler: rigRepo must share the same db handle"],
    ["sessionNames before sessionRecords", ["sessionNames", "sessionRecords"], "SessionReconciler: sessionNames must share the same db handle"],
    ["sessionRecords before eventBus", ["sessionRecords", "eventBus"], "SessionReconciler: sessionRecords must share the same db handle"],
    ["eventBus before seatWriter", ["eventBus", "seatWriter"], "SessionReconciler: eventBus must share the same db handle"],
  ])("composeSessionReconciler preserves refusal order: %s", (_label, pair, expected) => {
    const db = database();
    const other = database();
    const base = on(db);
    const foreign = on(other);
    const rig = pair.includes("composedRigRepo") ? foreign.composedRigRepo : base.composedRigRepo;
    const overrides: Record<string, unknown> = {};
    for (const key of pair) if (key !== "composedRigRepo") overrides[key] = foreign[key];
    expect(() => composeSessionReconciler(rig, partial<Parameters<typeof composeSessionReconciler>[1]>({ ...base, ...overrides }))).toThrow(expected);
  });

  it("composeRestoreOrchestrator preserves refusal order around composedRigRepo (personaLaunchWriter -> rigRepo -> nativePermissions)", () => {
    const db = database();
    const other = database();
    const base = on(db);
    const foreign = on(other);
    const restoreBase = {
      ...base,
      outboxPorts: testOutboxPorts(db),
      startupStore: partial<RestoreCompositionDeps["startupStore"]>({}),
      snapshotCapture: partial<SnapshotCapture>({ captureStore: new SqliteSnapshotCaptureStore(db) }),
      nodeLauncher: partial<RestoreCompositionDeps["nodeLauncher"]>({ sharesConnectionWith: (handle: unknown) => handle === db }),
    };
    expect(() => composeRestoreOrchestrator(withSeatEffortReads(partial<RestoreCompositionDeps>({
      ...restoreBase, personaLaunchWriter: new SqlitePersonaLaunchWriter(other), composedRigRepo: foreign.composedRigRepo,
    })))).toThrow("RestoreOrchestrator: personaLaunchWriter must share the same db handle");
    expect(() => composeRestoreOrchestrator(withSeatEffortReads(partial<RestoreCompositionDeps>({
      ...restoreBase, composedRigRepo: foreign.composedRigRepo, nativePermissions: foreign.nativePermissions,
    })))).toThrow("RestoreOrchestrator: rigRepo must share the same db handle");
  });

  it("composeRigInstantiator preserves refusal order around composedRigRepo (rigRepo -> sessionRegistry)", () => {
    const db = database();
    const other = database();
    const base = on(db);
    const foreign = on(other);
    const preflight = composeRigSpecPreflight(base.composedRigRepo, partial<Parameters<typeof composeRigSpecPreflight>[1]>({}));
    expect(() => composeRigInstantiator(partial<Parameters<typeof composeRigInstantiator>[0]>({
      ...base, nodeLauncher: partial<ComposedNodeLauncher>({ sharesConnectionWith: (handle: unknown) => handle === db }), preflight,
      composedRigRepo: foreign.composedRigRepo, sessionRegistry: foreign.sessionRegistry,
    }))).toThrow("RigInstantiator: rigRepo must share the same db handle");
  });

  it("composePodRigInstantiator preserves refusal order around composedRigRepo (projectionManifest -> rigRepo -> sessionRegistry)", () => {
    const db = database();
    const other = database();
    const base = on(db);
    const foreign = on(other);
    const podBase = {
      ...base,
      nodeLauncher: partial<ComposedNodeLauncher>({ sharesConnectionWith: (handle: unknown) => handle === db }),
    };
    expect(() => podRigInstantiatorOverSqlite(withSeatEffortReads(partial<Parameters<typeof podRigInstantiatorOverSqlite>[0]>({
      ...podBase, projectionManifest: new SqliteProjectionManifest(other), composedRigRepo: foreign.composedRigRepo,
    })))).toThrow("PodRigInstantiator: projectionManifest must share the same db handle");
    expect(() => podRigInstantiatorOverSqlite(withSeatEffortReads(partial<Parameters<typeof podRigInstantiatorOverSqlite>[0]>({
      ...podBase, composedRigRepo: foreign.composedRigRepo, sessionRegistry: foreign.sessionRegistry,
    })))).toThrow("PodRigInstantiator: rigRepo must share the same db handle");
  });

  it("composeRestoreOrchestrator preserves refusal order around nodeLauncher (snapshotCapture -> nodeLauncher -> outboxPorts / launchObservations)", () => {
    const db = database();
    const other = database();
    const base = on(db);
    const foreign = on(other);
    const restoreBase = {
      ...base,
      outboxPorts: testOutboxPorts(db),
      startupStore: partial<RestoreCompositionDeps["startupStore"]>({}),
      snapshotCapture: partial<SnapshotCapture>({ captureStore: new SqliteSnapshotCaptureStore(db) }),
      nodeLauncher: partial<RestoreCompositionDeps["nodeLauncher"]>({ sharesConnectionWith: (handle: unknown) => handle === db }),
    };
    const foreignLauncher = partial<RestoreCompositionDeps["nodeLauncher"]>({ sharesConnectionWith: (handle: unknown) => handle === other });
    expect(() => composeRestoreOrchestrator(withSeatEffortReads(partial<RestoreCompositionDeps>({
      ...restoreBase,
      snapshotCapture: partial<SnapshotCapture>({ captureStore: new SqliteSnapshotCaptureStore(other) }),
      nodeLauncher: foreignLauncher,
    })))).toThrow("RestoreOrchestrator: snapshotCapture must share the same db handle");
    expect(() => composeRestoreOrchestrator(withSeatEffortReads(partial<RestoreCompositionDeps>({
      ...restoreBase,
      nodeLauncher: foreignLauncher,
      outboxPorts: testOutboxPorts(other),
    })))).toThrow("RestoreOrchestrator: nodeLauncher must share the same db handle");
    expect(() => composeRestoreOrchestrator(withSeatEffortReads(partial<RestoreCompositionDeps>({
      ...restoreBase,
      nodeLauncher: foreignLauncher,
      launchObservations: foreign.launchObservations,
    })))).toThrow("RestoreOrchestrator: nodeLauncher must share the same db handle");
  });

  it("composeRigInstantiator preserves refusal order around nodeLauncher (eventBus -> nodeLauncher -> preflight)", () => {
    const db = database();
    const other = database();
    const base = on(db);
    const foreign = on(other);
    const samePreflight = composeRigSpecPreflight(base.composedRigRepo, partial<Parameters<typeof composeRigSpecPreflight>[1]>({}));
    const foreignPreflight = composeRigSpecPreflight(foreign.composedRigRepo, partial<Parameters<typeof composeRigSpecPreflight>[1]>({}));
    const foreignLauncher = partial<ComposedNodeLauncher>({ sharesConnectionWith: (handle: unknown) => handle === other });
    expect(() => composeRigInstantiator(partial<Parameters<typeof composeRigInstantiator>[0]>({
      ...base,
      eventBus: foreign.eventBus,
      nodeLauncher: foreignLauncher,
      preflight: samePreflight,
    }))).toThrow("RigInstantiator: eventBus must share the same db handle");
    expect(() => composeRigInstantiator(partial<Parameters<typeof composeRigInstantiator>[0]>({
      ...base,
      nodeLauncher: foreignLauncher,
      preflight: foreignPreflight,
    }))).toThrow("RigInstantiator: nodeLauncher must share the same db handle");
  });

  it("composePodRigInstantiator preserves refusal order around nodeLauncher (eventBus -> nodeLauncher -> inventory / podRepo)", () => {
    const db = database();
    const other = database();
    const base = on(db);
    const foreign = on(other);
    const foreignLauncher = partial<ComposedNodeLauncher>({ sharesConnectionWith: (handle: unknown) => handle === other });
    expect(() => podRigInstantiatorOverSqlite(withSeatEffortReads(partial<Parameters<typeof podRigInstantiatorOverSqlite>[0]>({
      ...base,
      eventBus: foreign.eventBus,
      nodeLauncher: foreignLauncher,
    })))).toThrow("PodRigInstantiator: eventBus must share the same db handle");
    expect(() => podRigInstantiatorOverSqlite(withSeatEffortReads(partial<Parameters<typeof podRigInstantiatorOverSqlite>[0]>({
      ...base,
      nodeLauncher: foreignLauncher,
      inventory: foreign.inventory,
    })))).toThrow("PodRigInstantiator: nodeLauncher must share the same db handle");
    expect(() => podRigInstantiatorOverSqlite(withSeatEffortReads(partial<Parameters<typeof podRigInstantiatorOverSqlite>[0]>({
      ...base,
      nodeLauncher: foreignLauncher,
      podRepo: foreign.podRepo,
    })))).toThrow("PodRigInstantiator: nodeLauncher must share the same db handle");
  });

  it("preserves the exact composedRigRepo.repository instance (does not substitute a fresh same-db RigRepository)", () => {
    const db = database();
    const deps = on(db);
    const marker = Symbol("exact-rig-repo");
    Object.defineProperty(deps.composedRigRepo.repository, marker, { value: true });
    const reconciler = composeSessionReconciler(deps.composedRigRepo, partial<Parameters<typeof composeSessionReconciler>[1]>(deps));
    expect(Reflect.get(Reflect.get(reconciler, "rigRepo"), marker)).toBe(true);
    const composedRestore = composeRestoreOrchestrator(withSeatEffortReads(partial<RestoreCompositionDeps>({
      ...deps,
      outboxPorts: testOutboxPorts(db),
      startupStore: partial<RestoreCompositionDeps["startupStore"]>({}),
      snapshotCapture: partial<SnapshotCapture>({ captureStore: new SqliteSnapshotCaptureStore(db) }),
      nodeLauncher: partial<RestoreCompositionDeps["nodeLauncher"]>({ sharesConnectionWith: (handle: unknown) => handle === db }),
    })));
    expect(Reflect.get(Reflect.get(composedRestore.orchestrator, "rigRepo"), marker)).toBe(true);
    const store = new SqliteRigMaterializationStore(db, deps.composedRigRepo, new SqliteRigRecords(db, deps.composedRigRepo));
    expect(Reflect.get(Reflect.get(store, "rigs"), marker)).toBe(true);
    const preflight = composeRigSpecPreflight(deps.composedRigRepo, partial<Parameters<typeof composeRigSpecPreflight>[1]>({}));
    const rigInst = composeRigInstantiator(partial<Parameters<typeof composeRigInstantiator>[0]>({ ...deps, nodeLauncher: partial<ComposedNodeLauncher>({ sharesConnectionWith: (handle: unknown) => handle === db }), preflight }));
    expect(Reflect.get(Reflect.get(rigInst, "rigRepo"), marker)).toBe(true);
    expect(Reflect.get(Reflect.get(Reflect.get(rigInst, "materialization"), "rigs"), marker)).toBe(true);
    const podInst = podRigInstantiatorOverSqlite(withSeatEffortReads(partial<Parameters<typeof podRigInstantiatorOverSqlite>[0]>({ ...deps, nodeLauncher: partial<ComposedNodeLauncher>({ sharesConnectionWith: (handle: unknown) => handle === db }) })));
    expect(Reflect.get(Reflect.get(Reflect.get(podInst, "deps"), "rigRepo"), marker)).toBe(true);
    expect(Reflect.get(Reflect.get(Reflect.get(Reflect.get(podInst, "deps"), "materialization"), "rigs"), marker)).toBe(true);
  });
});

describe("workspaces-985z slice G2 composer same-db controls, refusal order, and repository identity", () => {
  it("accepts same-db collaborators in SqliteSnapshotCapture, SqliteSeatRehydrateCapture, composeSessionTransport, and composeStartupOrchestrator", () => {
    const db = database();
    const deps = on(db);
    expect(() => new SnapshotCapture(deps)).not.toThrow();
    expect(() => new SqliteSeatRehydrateCapture(deps)).not.toThrow();
    expect(() => composeSessionTransport(deps.composedRigRepo, { ...partial<Parameters<typeof composeSessionTransport>[1]>(deps), clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock })).not.toThrow();
    expect(() => composeStartupOrchestrator(deps.composedRigRepo, partial<Parameters<typeof composeStartupOrchestrator>[1]>(deps))).not.toThrow();
  });

  it.each<readonly [string, readonly ("composedRigRepo" | "sessionRegistry" | "eventBus" | "snapshotRepo" | "checkpointStore" | "continuityStates" | "podRepo")[], string]>([
    ["rigRepo before sessionRegistry", ["composedRigRepo", "sessionRegistry"], "SnapshotCapture: rigRepo must share the same db handle"],
    ["sessionRegistry before eventBus", ["sessionRegistry", "eventBus"], "SnapshotCapture: sessionRegistry must share the same db handle"],
    ["eventBus before snapshotRepo", ["eventBus", "snapshotRepo"], "SnapshotCapture: eventBus must share the same db handle"],
    ["snapshotRepo before checkpointStore", ["snapshotRepo", "checkpointStore"], "SnapshotCapture: snapshotRepo must share the same db handle"],
    ["checkpointStore before continuityStates", ["checkpointStore", "continuityStates"], "SnapshotCapture: checkpointStore must share the same db handle"],
    ["continuityStates before podRepo", ["continuityStates", "podRepo"], "SnapshotCapture: continuityStates must share the same db handle"],
  ])("SqliteSnapshotCapture preserves refusal order: %s", (_label, pair, expected) => {
    const db = database();
    const other = database();
    const base = on(db);
    const foreign = on(other);
    const overrides: Record<string, unknown> = {};
    for (const key of pair) overrides[key] = foreign[key];
    expect(() => new SnapshotCapture(partial<ConstructorParameters<typeof SnapshotCapture>[0]>({ ...base, ...overrides }))).toThrow(expected);
  });

  it("composeSessionTransport preserves refusal order across all adjacent guard pairs", () => {
    const db = database();
    const other = database();
    const base = on(db);
    const foreign = on(other);
    const foreignSessionRecordsSameNames = partial<Parameters<typeof composeSessionTransport>[1]["sessionRecords"]>({
      sessionNameLookup: base.sessionNames,
    });
    // outbox split-DB branch (rigRepo shares sessionNames, outbox differs) wins over seatInventoryFacts
    expect(() => composeSessionTransport(base.composedRigRepo, { ...partial<Parameters<typeof composeSessionTransport>[1]>({
      ...base, outboxPorts: testOutboxPorts(other), seatInventoryFacts: foreign.seatInventoryFacts,
    }), clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock })).toThrow("SessionTransport requires outboxPorts bound to the SAME database connection as its own db: a split DB breaks the atomic outbox writes");
    // rigRepo mismatch wins over foreign sessionNameLookup (when outbox matches db, rigRepo on other, sessionRecords on third/other)
    const third = database();
    expect(() => composeSessionTransport(foreign.composedRigRepo, { ...partial<Parameters<typeof composeSessionTransport>[1]>({
      ...base, sessionRecords: on(third).sessionRecords,
    }), clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock })).toThrow("SessionTransport: rigRepo must share the same db handle");
    // sessionNameLookup wins over foreign seatMessages
    expect(() => composeSessionTransport(base.composedRigRepo, { ...partial<Parameters<typeof composeSessionTransport>[1]>({
      ...base, sessionRecords: foreign.sessionRecords, outboxPorts: { ...testOutboxPorts(db), seatMessages: testOutboxPorts(other).seatMessages },
    }), clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock })).toThrow("SessionTransport: sessionNameLookup must share the same db handle");
    // foreign seatMessages wins over foreign sessionRecords (same sessionNames)
    expect(() => composeSessionTransport(base.composedRigRepo, { ...partial<Parameters<typeof composeSessionTransport>[1]>({
      ...base, outboxPorts: { ...testOutboxPorts(db), seatMessages: testOutboxPorts(other).seatMessages }, sessionRecords: foreignSessionRecordsSameNames,
    }), clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock })).toThrow("SessionTransport requires outboxPorts bound to the SAME database connection as its own db: a split DB breaks the atomic outbox writes");
    // foreign sessionRecords (same sessionNames) wins over foreign seatInventoryFacts
    expect(() => composeSessionTransport(base.composedRigRepo, { ...partial<Parameters<typeof composeSessionTransport>[1]>({
      ...base, sessionRecords: foreignSessionRecordsSameNames, seatInventoryFacts: foreign.seatInventoryFacts,
    }), clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock })).toThrow("SessionTransport: sessionRecords must share the same db handle");
  });

  it("composeStartupOrchestrator preserves refusal order from launchObservations before composed SessionTransport guards", () => {
    const db = database();
    const other = database();
    const base = on(db);
    const foreign = on(other);
    expect(() => composeStartupOrchestrator(base.composedRigRepo, partial<Parameters<typeof composeStartupOrchestrator>[1]>({
      ...base, launchObservations: foreign.launchObservations, outboxPorts: testOutboxPorts(other),
    }))).toThrow("StartupOrchestrator: launchObservations must share the same db handle");
  });

  it("preserves the exact composedRigRepo.repository instance across SqliteSnapshotCapture, SqliteSeatRehydrateCapture, composeSessionTransport, and composeStartupOrchestrator", () => {
    const db = database();
    const deps = on(db);
    const marker = Symbol("exact-rig-repo");
    Object.defineProperty(deps.composedRigRepo.repository, marker, { value: true });
    const capture = new SnapshotCapture(deps);
    expect(Reflect.get(Reflect.get(capture, "rigRepo"), marker)).toBe(true);
    const rehydrate = new SqliteSeatRehydrateCapture(deps);
    expect(Reflect.get(Reflect.get(rehydrate, "rigRepo"), marker)).toBe(true);
    const transport = composeSessionTransport(deps.composedRigRepo, { ...partial<Parameters<typeof composeSessionTransport>[1]>(deps), clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock });
    expect(Reflect.get(Reflect.get(transport, "rigRepo"), marker)).toBe(true);
    const startup = composeStartupOrchestrator(deps.composedRigRepo, partial<Parameters<typeof composeStartupOrchestrator>[1]>(deps));
    expect(Reflect.get(Reflect.get(startup, "rigRepo"), marker)).toBe(true);
    expect(Reflect.get(Reflect.get(Reflect.get(startup, "sessionTransport"), "rigRepo"), marker)).toBe(true);
  });
});

describe("workspaces-985z slice H: checkedInventoryCaptureOptions edge guard controls", () => {
  const makeCapture = () => new ShadowCapture(
    { destination: "/unused", maxRecords: 1, maxBytes: 1024, capacity: 1, maxQueuedBytes: 1024, maxObservationBytes: 1024 },
    openPrivateShadowWriter,
  );

  it("same-db control: allows inventory capture when sessionRecords shares composedRigRepo.connection", () => {
    const db = database();
    const deps = on(db);
    const capture = makeCapture();
    const options = checkedInventoryCaptureOptions(deps.sessionRecords, capture, deps.composedRigRepo);
    expect(options.captureObserver).toBe(capture.observer);
  });

  it("fails closed when capture is active and composedRigRepo is missing", () => {
    const db = database();
    const deps = on(db);
    expect(() => checkedInventoryCaptureOptions(deps.sessionRecords, makeCapture(), undefined))
      .toThrow("inventory capture: sessionRecords must share the rig repository database connection");
  });

  it("returns empty capture options when capture is undefined even without composedRigRepo", () => {
    const db = database();
    const deps = on(db);
    expect(checkedInventoryCaptureOptions(deps.sessionRecords, undefined, undefined)).toEqual({});
  });
});

describe("a guard no construction can reach stays unreachable", () => {
  it("queue-repository's transitionLog is readonly, assigned once, and refused at SQLite composition before construction", () => {
    const abs = nodePath.join(SRC, "domain/queue-repository.ts");
    const source = ts.createSourceFile(abs, readFileSync(abs, "utf8"), ts.ScriptTarget.Latest, true);
    const writes: string[] = [];
    let declaredReadonly = false;
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyDeclaration(node) && node.name.getText(source) === "transitionLog") {
        declaredReadonly = (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Readonly) !== 0;
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && node.left.getText(source) === "this.transitionLog") {
        writes.push(node.right.getText(source));
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(declaredReadonly).toBe(true);
    expect(writes).toEqual(["queuePorts.transitions"]);

    const adapterAbs = nodePath.join(SRC, "adapters/sqlite-queue-ports.ts");
    const adapterSource = ts.createSourceFile(adapterAbs, readFileSync(adapterAbs, "utf8"), ts.ScriptTarget.Latest, true);
    let assertedAt = -1;
    let constructedAt = -1;
    const visitAdapter = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.expression.getText(adapterSource) === "assertSqliteQueuePortsShare") assertedAt = node.getStart(adapterSource);
      if (ts.isNewExpression(node) && node.expression.getText(adapterSource) === "QueueRepository") constructedAt = node.getStart(adapterSource);
      ts.forEachChild(node, visitAdapter);
    };
    visitAdapter(adapterSource);
    expect(assertedAt).toBeGreaterThan(-1);
    expect(assertedAt).toBeLessThan(constructedAt);
  });

  it("and the SQLite composer refuses that foreign port first, with its own text", () => {
    const db = database();
    const other = database();
    expect(() => composeQueueRepositoryFromPorts(db, on(db).eventBus, { ...sqliteQueuePorts(db), transitions: new SqliteQueueTransitions(other) }, { clock: systemClock, monotonicClock: nodeMonotonicClock }))
      .toThrow("QueueRepository: queuePorts.transitions must share the repository's database connection");
  });
});
