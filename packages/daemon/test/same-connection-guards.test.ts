import { readdirSync, readFileSync } from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeSeatPorts } from "../src/adapters/runtime-seat-ports.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { SqliteMissionControlActionStore } from "../src/adapters/sqlite-mission-control-action-store.js";
import { SqliteMissionControlWriteStore } from "../src/adapters/sqlite-mission-control-write-store.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteQueueTransitionTelemetry } from "../src/adapters/sqlite-queue-telemetry.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { sqliteSeatHandoverPersistence } from "../src/adapters/sqlite-seat-handover-persistence.js";
import { SqliteSeatInventoryFacts } from "../src/adapters/sqlite-seat-inventory-facts.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SqliteSeatStartupFacts } from "../src/adapters/sqlite-seat-startup-facts.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { SqliteTelemetryHistoryFacts } from "../src/adapters/sqlite-telemetry-history-facts.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { SqliteWorkflowStepTrails } from "../src/adapters/sqlite-workflow-step-trails.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { ClaudeNativeInbox } from "../src/domain/claude-native-inbox.js";
import { ContextMonitor } from "../src/domain/context-monitor.js";
import { EventBus } from "../src/domain/event-bus.js";
import { buildExecutionView } from "../src/domain/execution-view.js";
import { readTelemetryPage } from "../src/domain/finite-telemetry.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { assertOutboxPortsShare } from "../src/domain/outbox-ports.js";
import { makeIdleGateQitemPolicy } from "../src/domain/policies/idle-gate-qitem.js";
import { makeWorkflowKeepalivePolicy } from "../src/domain/policies/workflow-keepalive.js";
import { assertQueuePortsShare } from "../src/domain/queue-ports.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { runStuckSweep } from "../src/domain/queue-stuck-sweep.js";
import { Reconciler } from "../src/domain/reconciler.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { RigEdgeService } from "../src/domain/rig-edge-service.js";
import { RigLifecycleService } from "../src/domain/rig-lifecycle-service.js";
import { OperatingPostureService } from "../src/domain/rig-mode/operating-posture.js";
import { broadcastOver } from "../src/domain/rig-record-lifecycle.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { RigSpecSourceService } from "../src/domain/rig-spec-source-service.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { PodRigInstantiator } from "../src/domain/rigspec-instantiator.js";
import { makeHealthFindingWakePolicy, scanFindingState } from "../src/domain/rsi/health-finding-wake.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { MessageLedger } from "../src/domain/seat-messaging/message-ledger.js";
import { SeatStatusService } from "../src/domain/seat-status-service.js";
import { SessionReconciler } from "../src/domain/session-reconciler.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { SliceDetailProjector } from "../src/domain/slices/slice-detail-projector.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import { WatchdogAutoRegistration } from "../src/domain/watchdog-auto-registration.js";
import { WorkflowProjector } from "../src/domain/workflow-projector.js";
import { WorkflowRuntime } from "../src/domain/workflow-runtime.js";
import { createApp } from "../src/server.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { seatPersistence } from "./helpers/seat-persistence.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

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
  const rigRepo = new RigRepository(db);
  const sessionRecords = new SqliteSessionRecords(db);
  const sessionRegistry = new SessionRegistry(db, sessionRecords);
  const eventLog = new SqliteRigEventLog(db);
  const eventBus = new EventBus(db, eventLog);
  return {
    db,
    rigRepo,
    sessionRecords,
    sessionRegistry,
    eventLog,
    eventBus,
    discoveryRepo: new SqliteDiscoveryRepository(db),
    rigRecords: new SqliteRigRecords(db, rigRepo),
    snapshotRepo: new SqliteSnapshotRepository(db),
    checkpointStore: new SqliteCheckpointStore(db),
    watchdogJobs: new SqliteWatchdogJobs(db),
    workflowInstances: new SqliteWorkflowInstances(db),
    workflowStepTrails: new SqliteWorkflowStepTrails(db),
    workflowSpecs: new SqliteWorkflowSpecs(db),
    seatWriter: new SqliteSeatWriter(db, sessionRegistry),
    inventory: inventoryOver(db),
    outbox: new OutboxHandler(db),
    queueRepo: new QueueRepository(db, eventBus, sqliteQueuePorts(db)),
    launchGenerations: testLaunchGenerations(db, sessionRegistry),
  };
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
  // ---- adapters ----
  { site: "adapters/runtime-seat-ports.ts", text: "RuntimeSeatPorts: the event log must write through the same database connection as the ports' own (db)",
    act: (db, other) => new RuntimeSeatPorts(partial<ConstructorParameters<typeof RuntimeSeatPorts>[0]>({ db, eventLog: on(other).eventLog })) },
  { site: "adapters/sqlite-mission-control-write-store.ts", code: "action_log_other_connection",
    text: "the mission-control action log writes through a different database connection than the write contract's own (deps.db); its appends would fall outside the contract's transaction",
    act: (db, other) => new SqliteMissionControlWriteStore(partial<ConstructorParameters<typeof SqliteMissionControlWriteStore>[0]>({
      ...on(db), actionLog: new MissionControlActionLog(new SqliteMissionControlActionStore(other)) })) },
  ...(["sessionRecords", "discoveryRepo", "launchGenerations"] as const).map((member): Row => ({
    site: "adapters/sqlite-seat-handover-persistence.ts", text: `SeatHandoverService: ${member} must share the same db handle`,
    act: (db, other) => sqliteSeatHandoverPersistence(db)(partial<Parameters<ReturnType<typeof sqliteSeatHandoverPersistence>>[0]>({ ...on(db), [member]: on(other)[member] })),
  })),
  { site: "adapters/sqlite-seat-reader.ts", text: "SqliteSeatReader: session records must share the database connection",
    act: (db, other) => new SqliteSeatReader(db, on(other).sessionRecords) },

  // ---- the native inbox and the event log ----
  { site: "domain/claude-native-inbox.ts", text: "ClaudeNativeInbox: the event log must write through the same database connection as the inbox's own (db)",
    act: (db, other) => new ClaudeNativeInbox(partial<ConstructorParameters<typeof ClaudeNativeInbox>[0]>({ ...on(db), eventLog: on(other).eventLog })) },
  { site: "domain/claude-native-inbox.ts", text: "ClaudeNativeInbox requires an OutboxCustody bound to the SAME database connection as deps.db: a split DB breaks the atomic native send",
    act: (db, other) => new ClaudeNativeInbox(partial<ConstructorParameters<typeof ClaudeNativeInbox>[0]>({ ...on(db), outbox: on(other).outbox })) },
  { site: "domain/context-monitor.ts", text: "ContextMonitor: the event log must read through the same database connection as the monitor's own (db)",
    act: (db, other) => new ContextMonitor(db, partial<ConstructorParameters<typeof ContextMonitor>[1]>({}), on(db).sessionRecords, on(other).eventLog, new SqliteSeatStartupFacts(db)) },
  { site: "domain/context-monitor.ts", text: "ContextMonitor: startup facts must read through the same database connection",
    act: (db, other) => new ContextMonitor(db, partial<ConstructorParameters<typeof ContextMonitor>[1]>({}), on(db).sessionRecords, on(db).eventLog, new SqliteSeatStartupFacts(other)) },
  { site: "domain/event-bus.ts", text: "EventBus: the event log must write through the same database connection as the bus's own (db)",
    act: (db, other) => new EventBus(db, on(other).eventLog) },
  { site: "domain/seat-status-service.ts", text: "SeatStatusService: the event log must write through the same database connection as the rig repository's",
    act: (db, other) => new SeatStatusService({ rigRepo: on(db).rigRepo, eventLog: on(other).eventLog, inventory: on(db).inventory }) },

  // ---- watchdog jobs readers ----
  { site: "domain/execution-view.ts", text: "buildExecutionView: watchdog jobs must use the same database connection as db",
    act: (db, other) => buildExecutionView(partial<Parameters<typeof buildExecutionView>[0]>({ db, watchdogJobs: on(other).watchdogJobs })) },
  { site: "domain/policies/idle-gate-qitem.ts", text: "makeIdleGateQitemPolicy: watchdog jobs must use the same database connection as db",
    act: (db, other) => makeIdleGateQitemPolicy(partial<Parameters<typeof makeIdleGateQitemPolicy>[0]>({ db, watchdogJobs: on(other).watchdogJobs })) },
  { site: "domain/policies/workflow-keepalive.ts", text: "makeWorkflowKeepalivePolicy: workflowInstances must read the same database connection as db",
    act: (db, other) => makeWorkflowKeepalivePolicy(partial<Parameters<typeof makeWorkflowKeepalivePolicy>[0]>({ ...on(db), workflowInstances: on(other).workflowInstances })) },
  { site: "domain/policies/workflow-keepalive.ts", text: "makeWorkflowKeepalivePolicy: watchdog jobs must use the same database connection as db",
    act: (db, other) => makeWorkflowKeepalivePolicy(partial<Parameters<typeof makeWorkflowKeepalivePolicy>[0]>({ ...on(db), watchdogJobs: on(other).watchdogJobs })) },
  { site: "domain/rsi/health-finding-wake.ts", text: "scanFindingState: watchdog jobs must use the same database connection as db",
    act: (db, other) => scanFindingState(db, partial<Parameters<typeof scanFindingState>[1]>({}), [], new Date("2026-01-01T00:00:00Z"), "job-1", 30, on(other).watchdogJobs) },
  { site: "domain/rsi/health-finding-wake.ts", text: "makeHealthFindingWakePolicy: watchdog jobs must use the same database connection as db",
    act: (db, other) => makeHealthFindingWakePolicy(partial<Parameters<typeof makeHealthFindingWakePolicy>[0]>({ db, watchdogJobs: on(other).watchdogJobs })) },
  { site: "domain/watchdog-auto-registration.ts", text: "WatchdogAutoRegistration: watchdog jobs must use the same database connection as db",
    act: (db, other) => new WatchdogAutoRegistration(partial<ConstructorParameters<typeof WatchdogAutoRegistration>[0]>({ db, jobsRepo: on(other).watchdogJobs })) },
  { site: "domain/queue-stuck-sweep.ts", text: "runStuckSweep: watchdog jobs must use the same database connection as db",
    // The sweep reports a failed tick rather than throwing: the row rethrows the reported error so it is asserted like the others.
    act: async (db, other) => {
      const result = await runStuckSweep(partial<Parameters<typeof runStuckSweep>[0]>({ db, queueRepo: on(other).queueRepo, log: () => undefined }));
      if (result.outcome === "failed") throw new Error(result.error);
      return result;
    } },

  // ---- queue and outbox ports ----
  ...(["watchdogJobs", "transitions", "items", "wakes", "telemetry"] as const).map((member): Row => ({
    site: "domain/queue-ports.ts",
    text: member === "watchdogJobs" ? "QueueRepository: watchdog jobs must use the same database connection as db" : `QueueRepository: queuePorts.${member} must share the repository's database connection`,
    act: (db, other) => assertQueuePortsShare({ ...sqliteQueuePorts(db), [member]: sqliteQueuePorts(other)[member] }, db),
  })),
  { site: "domain/queue-repository.ts", text: "QueueRepository: watchdog jobs must use the same database connection as db",
    act: (db, other) => on(db).queueRepo.attachWatchdogJobsRepository(on(other).watchdogJobs) },
  { site: "domain/queue-repository.ts", code: "outbox_db_mismatch",
    text: "attachOutbox requires an OutboxHandler bound to the SAME database connection as the queue repository — a split DB breaks the atomic close+intent seam",
    act: (db, other) => on(db).queueRepo.attachOutbox(on(other).outbox, testOutboxPorts(db).seatDirectory) },
  ...(["outbox", "seatMessages"] as const).map((member): Row => ({
    site: "domain/outbox-ports.ts",
    text: "${owner} requires outboxPorts bound to the SAME database connection as its own db: a split DB breaks the atomic outbox writes",
    message: "RowOwner requires outboxPorts bound to the SAME database connection as its own db: a split DB breaks the atomic outbox writes",
    act: (db, other) => assertOutboxPortsShare(db, { ...testOutboxPorts(db), [member]: member === "outbox" ? new OutboxHandler(other) : new MessageStore(other) }, "RowOwner"),
  })),
  { site: "domain/seat-messaging/message-ledger.ts", text: "MessageLedger requires an OutboxCustody bound to the SAME database connection as its own db: a split DB breaks the atomic accept",
    act: (db, other) => new MessageLedger(db, on(other).outbox) },
  { site: "domain/finite-telemetry.ts", text: "telemetry_queue_source_unavailable",
    act: (db, other) => readTelemetryPage(new SqliteTelemetryHistoryFacts(db), { hostId: "host-test", bootEpoch: "boot-test" }, "queue-transitions", {}, undefined, new SqliteQueueTransitionTelemetry(other)) },

  // ---- seat inventory, launch and sessions ----
  { site: "adapters/sqlite-seat-inventory-facts.ts", text: "SeatInventoryService: the seat reader must read the same database connection as the facts (identity is read inside the facts' one snapshot)",
    act: (db, other) => new SqliteSeatInventoryFacts(db, new SqliteSeatReader(other)) },
  { site: "domain/node-launcher.ts", text: "NodeLauncher: seatWriter must share the same db handle",
    act: (db, other) => new NodeLauncher(partial<ConstructorParameters<typeof NodeLauncher>[0]>({ ...on(db), host: fixedHostEnvironment(), seatWriter: on(other).seatWriter })) },
  { site: "domain/reconciler.ts", text: "Reconciler: sessionRecords must share the same db handle",
    act: (db, other) => new Reconciler(partial<ConstructorParameters<typeof Reconciler>[0]>({ ...on(db), sessionRecords: on(other).sessionRecords })) },
  { site: "domain/session-registry.ts", text: "SessionRegistry: the session records must share the registry's db handle",
    act: (db, other) => new SessionRegistry(db, on(other).sessionRecords) },
  ...(["sessionRecords", "seatWriter"] as const).map((member): Row => ({
    site: "domain/session-reconciler.ts", text: `SessionReconciler: ${member} must share the same db handle`,
    act: (db, other) => new SessionReconciler(partial<ConstructorParameters<typeof SessionReconciler>[0]>({ ...on(db), [member]: on(other)[member] })),
  })),
  { site: "domain/startup-orchestrator.ts", text: "StartupOrchestrator: sessionRecords must share the same db handle",
    act: (db, other) => new StartupOrchestrator(partial<ConstructorParameters<typeof StartupOrchestrator>[0]>({ ...on(db), sessionRecords: on(other).sessionRecords })) },
  { site: "domain/seat-lifecycle-service.ts", text: "SeatLifecycleService: sessionRecords must share the same db handle",
    act: (db, other) => new SeatLifecycleService(partial<ConstructorParameters<typeof SeatLifecycleService>[0]>({
      ...on(db), startupStore: partial<ConstructorParameters<typeof SeatLifecycleService>[0]["startupStore"]>({}), sessionRecords: on(other).sessionRecords })) },
  { site: "domain/seat-lifecycle-service.ts", text: "SeatLifecycleService: seatLifecyclePorts must share the same db handle",
    act: (db, other) => new SeatLifecycleService(partial<ConstructorParameters<typeof SeatLifecycleService>[0]>({
      ...on(db), startupStore: partial<ConstructorParameters<typeof SeatLifecycleService>[0]["startupStore"]>({}),
      seatLifecyclePorts: seatPersistence(other).seatLifecyclePorts })) },

  // ---- rig records, teardown, snapshot and restore ----
  ...(["sessionRecords", "snapshotRepo", "checkpointStore"] as const).map((member): Row => ({
    site: "domain/restore-orchestrator.ts", text: `RestoreOrchestrator: ${member} must share the same db handle`,
    act: (db, other) => new RestoreOrchestrator(partial<ConstructorParameters<typeof RestoreOrchestrator>[0]>({
      ...on(db), startupStore: partial<ConstructorParameters<typeof RestoreOrchestrator>[0]["startupStore"]>({}), outboxPorts: testOutboxPorts(db), [member]: on(other)[member] })),
  })),
  ...(["snapshotRepo", "checkpointStore"] as const).map((member): Row => ({
    site: "domain/snapshot-capture.ts", text: `SnapshotCapture: ${member} must share the same db handle`,
    act: (db, other) => new SnapshotCapture(partial<ConstructorParameters<typeof SnapshotCapture>[0]>({ ...on(db), [member]: on(other)[member] })),
  })),
  { site: "domain/rig-edge-service.ts", text: "RigEdgeService: rigRecords must share the same db handle",
    act: (db, other) => new RigEdgeService({ db, rigRepo: on(db).rigRepo, eventBus: on(db).eventBus, rigRecords: on(other).rigRecords }) },
  ...(["sessionRecords", "discoveryRepo", "rigRecords"] as const).map((member): Row => ({
    site: "domain/rig-lifecycle-service.ts", text: `RigLifecycleService: ${member} must share the same db handle`,
    act: (db, other) => new RigLifecycleService(partial<ConstructorParameters<typeof RigLifecycleService>[0]>({ ...on(db), [member]: on(other)[member] })),
  })),
  ...(["sessionRecords", "rigRecords"] as const).map((member): Row => ({
    site: "domain/rig-teardown.ts", text: `RigTeardownOrchestrator: ${member} must share the same db handle`,
    act: (db, other) => new RigTeardownOrchestrator(partial<ConstructorParameters<typeof RigTeardownOrchestrator>[0]>({
      ...on(db), snapshotCapture: partial<SnapshotCapture>({ db }), [member]: on(other)[member] })),
  })),
  { site: "domain/rig-spec-source-service.ts", text: "RigSpecSourceService: eventBus must share the rig repository's db handle",
    act: (db, other) => new RigSpecSourceService({ rigRepo: on(db).rigRepo, rigRecords: on(db).rigRecords, broadcast: broadcastOver(on(other).eventBus),
      trust: partial<ConstructorParameters<typeof RigSpecSourceService>[0]["trust"]>({}) }) },
  { site: "domain/rig-spec-source-service.ts", text: "RigSpecSourceService: rigRecords must share the rig repository's db handle",
    act: (db, other) => new RigSpecSourceService({ rigRepo: on(db).rigRepo, rigRecords: on(other).rigRecords, broadcast: broadcastOver(on(db).eventBus),
      trust: partial<ConstructorParameters<typeof RigSpecSourceService>[0]["trust"]>({}) }) },
  { site: "domain/rigspec-instantiator.ts", text: "PodRigInstantiator: inventory must read the same database connection as db (the running-session count runs inside the create transaction)",
    act: (db, other) => new PodRigInstantiator(partial<ConstructorParameters<typeof PodRigInstantiator>[0]>({
      ...on(db), nodeLauncher: partial<NodeLauncher>({ db }), inventory: on(other).inventory })) },

  // ---- workflow ----
  { site: "domain/rig-mode/operating-posture.ts", text: "OperatingPostureService: workflowInstances must read the same database connection as db",
    act: (db, other) => {
      type P = ConstructorParameters<typeof OperatingPostureService>;
      return new OperatingPostureService(db, on(other).workflowInstances, partial<P[2]>({}), partial<P[3]>({}), () => "/nonexistent");
    } },
  ...(["workflowInstances", "workflowStepTrails"] as const).map((member): Row => ({
    site: "domain/slices/slice-detail-projector.ts", text: `SliceDetailProjector: ${member} must read the same database connection as db`,
    act: (db, other) => new SliceDetailProjector(partial<ConstructorParameters<typeof SliceDetailProjector>[0]>({ ...on(db), [member]: on(other)[member] })),
  })),
  ...([
    ["watchdogJobs", "WorkflowProjector: watchdog jobs must use the same database connection as db"],
    ["inventory", "WorkflowProjector: inventory must read the same database connection as db (role resolution reads assigned work inside the projector's transaction)"],
  ] as const).map(([member, text]): Row => ({
    site: "domain/workflow-projector.ts", text,
    act: (db, other) => {
      type P = ConstructorParameters<typeof WorkflowProjector>;
      const same = on(db);
      const pick = member === "inventory" ? { inventory: on(other).inventory, jobs: same.watchdogJobs } : { inventory: same.inventory, jobs: on(other).watchdogJobs };
      return new WorkflowProjector(db, pick.inventory, same.eventBus, same.queueRepo, partial<P[4]>({}), partial<P[5]>({}), partial<P[6]>({}), () => new Date(),
        partial<P[8]>({}), pick.jobs);
    },
  })),
  ...([
    ["watchdogJobsRepo", "WorkflowRuntime: watchdog jobs must use the same database connection as db"],
    ["workflowSpecs", "WorkflowRuntime: workflowSpecs must read the same database connection as db (the spec cache reads workflow_instances to see which versions unfinished work pins)"],
    ["workflowInstances", "WorkflowRuntime: workflowInstances must be the store of the runtime's own connection (it runs the instance writes inside its transaction on that connection)"],
    ["workflowStepTrails", "WorkflowRuntime: workflowStepTrails must be the store of the runtime's own connection (it runs the trail appends inside its transaction on that connection)"],
    ["inventory", "WorkflowRuntime: inventory must read the same database connection as db (role resolution reads assigned work inside the runtime's transaction)"],
  ] as const).map(([member, text]): Row => ({
    site: "domain/workflow-runtime.ts", text,
    act: (db, other) => {
      const same = { ...on(db), watchdogJobsRepo: on(db).watchdogJobs };
      const foreign = { ...on(other), watchdogJobsRepo: on(other).watchdogJobs };
      return new WorkflowRuntime(partial<ConstructorParameters<typeof WorkflowRuntime>[0]>({ ...same, [member]: foreign[member] }));
    },
  })),

  // ---- createApp ----
  ...(["snapshotRepo", "discoveryRepo"] as const).map((member): Row => ({
    site: "server.ts", text: `createApp: ${member} must share the same db handle`,
    act: (db, other) => createApp({ ...createTestApp(db), [member]: on(other)[member] }),
  })),
  { site: "server.ts", text: "createApp: deliveryGuard and outboxHandler must share the same db handle",
    act: (db, other) => {
      const tmux = new TmuxAdapter(() => Promise.resolve(""));
      tmux.deliveryGuard = new SeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
      return createApp({ ...createTestApp(db, { tmux }), outboxHandler: new OutboxHandler(other) });
    } },
  { site: "server.ts", text: "createApp: sessionTransport and outboxHandler must share the same db handle",
    act: (db, other) => {
      const tmux = new TmuxAdapter(() => Promise.resolve(""));
      const sessionTransport = new SessionTransport({ seatWriter: on(db).seatWriter, host: fixedHostEnvironment(), db, tmuxAdapter: tmux, rigRepo: on(db).rigRepo,
        sessionRecords: on(db).sessionRecords, outboxPorts: testOutboxPorts(db), sleep: async () => {} });
      return createApp({ ...createTestApp(db, { tmux }), sessionTransport, outboxHandler: new OutboxHandler(other) });
    } },
];

/**
 * Guards no construction can reach with a foreign handle, each with the reason and the structural row that proves it. A mismatch row for one
 * would have to bypass the earlier check that already refuses the same handle, which pins nothing.
 */
const UNREACHABLE: Array<{ site: string; text: string; reason: string }> = [
  { site: "domain/queue-repository.ts", text: "legacy closure overdue history must use the same database connection",
    reason: "transitionLog is readonly and assigned once, from queuePorts.transitions, after assertQueuePortsShare refused a foreign transitions port" },
];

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
  it.each(ROWS.map((row, i) => [`#${i} ${row.site}: ${row.message ?? row.text}`.slice(0, 160), i] as const))("%s", async (_name, i) => {
    const row = ROWS[i]!;
    const got = await refusal(row);
    expect(got.message).toBe(row.message ?? row.text);
    if (row.code !== undefined) expect(got.code).toBe(row.code);
  });
});

// ---- census: the table covers every guard in src ----

const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
  entry.isDirectory() ? walk(nodePath.join(dir, entry.name)) : entry.isFile() && entry.name.endsWith(".ts") ? [nodePath.join(dir, entry.name)] : []);
/** The connection questions a guard asks: the transitional method and the three wrappers that ask it (readsSameEventsAs, sharesQueueSnapshot, servesOutbox). */
const QUESTIONS = new Set(["sharesConnectionWith", "readsSameEventsAs", "sharesQueueSnapshot", "servesOutbox"]);

interface Guard { site: string; line: number; text: string; code?: string; questions: number; form: "if" | "call" }

function literalText(node: ts.Expression, source: ts.SourceFile): string | undefined {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.getText(source).slice(1, -1);
  return undefined;
}

/** The adapter-side form a guard takes once it leaves the domain (adapters/sqlite-connection.ts): one connection question, its text the third argument. */
const ADAPTER_GUARD = "requireSameConnection";

/**
 * The guards of one source file, in either form: `if (<asks a connection question>) throw new X(...)`, with the number of questions its
 * condition asks, or a call `requireSameConnection(own, collaborator, "<text>")`, which asks one. A text that is not a literal reads as
 * "(no literal text)", which no row names, so the census refuses it.
 */
function guardsInSource(source: ts.SourceFile, site: string): { guards: Guard[]; ifsRead: number } {
  const guards: Guard[] = [];
  let ifsRead = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === ADAPTER_GUARD) {
      const message = node.arguments[2];
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      guards.push({ site, line, text: (message && literalText(message, source)) ?? "(no literal text)", questions: 1, form: "call" });
    }
    if (ts.isIfStatement(node)) {
      ifsRead++;
      let questions = 0;
      const count = (n: ts.Node): void => {
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && QUESTIONS.has(n.expression.name.text)) questions++;
        ts.forEachChild(n, count);
      };
      count(node.expression);
      const then = node.thenStatement;
      const thrown = ts.isThrowStatement(then) ? then : ts.isBlock(then) ? then.statements.find(ts.isThrowStatement) : undefined;
      if (questions > 0 && thrown && ts.isNewExpression(thrown.expression)) {
        const texts = (thrown.expression.arguments ?? []).map((a) => literalText(a, source)).filter((t): t is string => t !== undefined);
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        guards.push(texts.length >= 2 ? { site, line, code: texts[0], text: texts[1]!, questions, form: "if" } : { site, line, text: texts[0] ?? "(no literal text)", questions, form: "if" });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { guards, ifsRead };
}

/** Every guard under src/, in either form (guardsInSource). */
function guardsInSrc(): { guards: Guard[]; filesRead: number; ifsRead: number } {
  const guards: Guard[] = [];
  let ifsRead = 0;
  const files = walk(SRC);
  for (const abs of files) {
    const source = ts.createSourceFile(abs, readFileSync(abs, "utf8"), ts.ScriptTarget.Latest, true);
    const found = guardsInSource(source, nodePath.relative(SRC, abs).split(nodePath.sep).join("/"));
    guards.push(...found.guards);
    ifsRead += found.ifsRead;
  }
  return { guards, filesRead: files.length, ifsRead };
}

describe("the table is the census of guards in src", () => {
  const { guards, filesRead, ifsRead } = guardsInSrc();
  const key = (g: { site: string; text: string }) => `${g.site} | ${g.text}`;

  it("reads the whole of src (positive control: the population it filtered)", () => {
    expect(filesRead).toBeGreaterThan(500);
    expect(ifsRead).toBeGreaterThan(5000);
    expect(guards.length).toBeGreaterThan(60);
    expect(guards.filter((g) => g.form === "call").length).toBeGreaterThan(0);
  });

  it("finds a guard in both forms and nothing else (controls on a written source)", () => {
    const text = [
      'if (!a.sharesConnectionWith(db) || !b.servesOutbox(db)) throw new Error("domain form");',
      'requireSameConnection(db, seats, "adapter form");',
      "requireSameConnection(db, seats, message);",
      'if (!a.sharesConnectionWith(db)) log("no throw");',
      'other(db, seats, "not a guard");',
      "// requireSameConnection(db, seats, \"a comment\");",
    ].join("\n");
    const found = guardsInSource(ts.createSourceFile("x.ts", text, ts.ScriptTarget.Latest, true), "x.ts");
    expect(found.guards.map((g) => [g.line, g.text, g.questions, g.form])).toEqual([[1, "domain form", 2, "if"], [2, "adapter form", 1, "call"], [3, "(no literal text)", 1, "call"]]);
  });

  it("every guard has one row per connection question in its condition, and every row names a guard", () => {
    const want = new Map<string, number>();
    for (const g of guards) want.set(key(g), (want.get(key(g)) ?? 0) + g.questions);
    const have = new Map<string, number>();
    for (const r of ROWS) have.set(key(r), (have.get(key(r)) ?? 0) + 1);
    for (const u of UNREACHABLE) have.set(key(u), (have.get(key(u)) ?? 0) + 1);
    const missing = [...want].filter(([k, n]) => (have.get(k) ?? 0) < n).map(([k, n]) => `${k} (wants ${n}, has ${have.get(k) ?? 0})`);
    const stray = [...have].filter(([k, n]) => (want.get(k) ?? 0) < n).map(([k, n]) => `${k} (has ${n}, census ${want.get(k) ?? 0})`);
    expect({ missing, stray }).toEqual({ missing: [], stray: [] });
  });

  it("a structured guard's row carries its code", () => {
    const coded = guards.filter((g) => g.code !== undefined);
    expect(coded.length).toBeGreaterThan(0);
    for (const g of coded) expect(ROWS.filter((r) => key(r) === key(g)).map((r) => r.code)).toEqual([g.code]);
  });
});

describe("a guard no construction can reach stays unreachable", () => {
  it("queue-repository's legacy closure guard checks the transitions port the constructor already checked", () => {
    const abs = nodePath.join(SRC, "domain/queue-repository.ts");
    const source = ts.createSourceFile(abs, readFileSync(abs, "utf8"), ts.ScriptTarget.Latest, true);
    const writes: string[] = [];
    let declaredReadonly = false;
    let assertedAt = -1;
    let assignedAt = -1;
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyDeclaration(node) && node.name.getText(source) === "transitionLog") {
        declaredReadonly = (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Readonly) !== 0;
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && node.left.getText(source) === "this.transitionLog") {
        writes.push(node.right.getText(source));
        assignedAt = node.getStart(source);
      }
      if (ts.isCallExpression(node) && node.expression.getText(source) === "assertQueuePortsShare") assertedAt = node.getStart(source);
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(declaredReadonly).toBe(true);
    expect(writes).toEqual(["queuePorts.transitions"]);
    expect(assertedAt).toBeGreaterThan(-1);
    expect(assertedAt).toBeLessThan(assignedAt);
  });

  it("and the constructor refuses that foreign port first, with its own text", () => {
    const db = database();
    const other = database();
    expect(() => new QueueRepository(db, on(db).eventBus, { ...sqliteQueuePorts(db), transitions: new SqliteQueueTransitions(other) }))
      .toThrow("QueueRepository: queuePorts.transitions must share the repository's database connection");
  });
});
