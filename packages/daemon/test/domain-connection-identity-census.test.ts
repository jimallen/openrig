import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
// workspaces-pocg.30: Mechanical AST census pinning that ZERO domain types, ports, or services
// declare or forward a database connection/store-identity predicate (HEX-002 class).
// Retired to zero across Slices P1..P5; no ratchet or allowlist remains.

import { readdirSync, readFileSync } from "node:fs";
import { seatAttachCommand } from "../src/adapters/tmux-server.js";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { bindSqliteConnection, sqliteConnectionOf, sqliteDbFor } from "../src/adapters/sqlite-connection-identity.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatStartupFacts } from "../src/adapters/sqlite-seat-startup-facts.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { SqliteWorkflowStepTrails } from "../src/adapters/sqlite-workflow-step-trails.js";
import { SqliteQueueTransitionTelemetry } from "../src/adapters/sqlite-queue-telemetry.js";
import { SqliteTelemetryHistoryFacts } from "../src/adapters/sqlite-telemetry-history-facts.js";
import { assertSqliteQueuePortsShare, composeQueueRepository, sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { composeWorkflowKeepalivePolicy } from "../src/adapters/sqlite-policy-composition.js";
import { SqliteOperatingPostureRecords } from "../src/adapters/sqlite-operating-posture-records.js";
import { SqliteSliceDetailRigs } from "../src/adapters/sqlite-slice-detail-rigs.js";
import { composeWorkflowProjector, composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { SqliteQueueWakes } from "../src/adapters/sqlite-queue-wakes.js";
import { SqliteWaitingRecoveryOwner } from "../src/adapters/sqlite-waiting-recovery-owner.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { SqliteMissionControlActionStore } from "../src/adapters/sqlite-mission-control-action-store.js";
import { SqliteMissionControlWriteStore } from "../src/adapters/sqlite-mission-control-write-store.js";
import { SqliteReviewRecords } from "../src/adapters/sqlite-review-records.js";
import { SqliteSliceIndexes } from "../src/adapters/sqlite-slice-indexes.js";
import { composeViewProjector } from "../src/adapters/sqlite-custom-views.js";
import { composeIdleGateQitemPolicy } from "../src/adapters/sqlite-policy-composition.js";
import { composeWatchdogAutoRegistration } from "../src/adapters/sqlite-watchdog-registration-facts.js";
import { countArchivableTransitions } from "../src/adapters/sqlite-storage-retention.js";
import { composeQueueRecoveryOwnsWake, composeReadWakeLadderBackstop, composeRunWakeLadderTick } from "../src/adapters/sqlite-wake-ladder-composition.js";
import { composeEnsureStuckExceptionItem } from "../src/adapters/sqlite-workflow-exception-composition.js";
import { composeMissionControlFleetCliCapability } from "../src/adapters/sqlite-mission-control-fleet-composition.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { assertSqliteOutboxPortsShare } from "../src/adapters/sqlite-outbox-ports.js";
import { composeMessageLedger } from "../src/adapters/sqlite-message-ledger-composition.js";
import { assertNativeInboxConnections } from "../src/adapters/native-inbox-connections.js";
import { NodeDeliveryLeaseScope } from "../src/adapters/node-delivery-lease-scope.js";
import { SqliteSeatDeliveryGuardStorage, composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { SqliteQueuedMessages } from "../src/adapters/sqlite-queued-messages.js";
import { composeSessionTransport } from "../src/adapters/sqlite-session-transport-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSessionReconcilerStorage } from "../src/adapters/sqlite-session-reconciler-storage.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { SqliteResumeTokenFacts } from "../src/adapters/sqlite-resume-token-facts.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { SqliteSnapshotCaptureStore } from "../src/adapters/sqlite-snapshot-capture-store.js";
import { SqliteSnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteRigTeardownStorage } from "../src/adapters/sqlite-rig-teardown.js";
import { composeRestoreOrchestrator } from "../src/adapters/sqlite-restore-composition.js";
import { composeRigTeardownOrchestrator } from "../src/adapters/sqlite-lifecycle-b-composition.js";
import { composeRigSpecExporter } from "../src/adapters/sqlite-rigspec-composition.js";
import { composeBootstrapOrchestrator, composePodRigInstantiator } from "../src/adapters/sqlite-running-name-composition.js";
import { SqliteWhoamiRecords } from "../src/adapters/sqlite-whoami-records.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteProjectionManifest } from "../src/adapters/sqlite-projection-manifest.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import type { NativePermissionRecords } from "../src/domain/native-permission-records.js";
import type { AppliedLaunchObservations } from "../src/domain/applied-launch-observation-store.js";
import type { ProjectionManifest } from "../src/domain/projection-manifest-store.js";
import type { PendingRenewalStore } from "../src/domain/seat-pending-renewal.js";
import type { StartupContextWriter } from "../src/domain/startup-orchestrator.js";
import { DefaultOccupantInvalidator, type OccupantInvalidator } from "../src/domain/occupant-invalidator.js";
import { BootstrapRepository, type BootstrapRecords } from "../src/domain/bootstrap-repository.js";
import { ExternalInstallExecutor, type ExternalInstallJournal } from "../src/domain/external-install-executor.js";
import { RuntimeVerifier } from "../src/domain/runtime-verifier.js";
import type { RuntimeVerifications } from "../src/domain/runtime-verifications.js";
import type { PackageRepository } from "../src/domain/bundle/package-repository.js";
import type { InstallRepository } from "../src/domain/install-repository.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { composeNodeLauncher, composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { SqliteSeatInventoryFacts, sqliteConnectionForSeatInventory } from "../src/adapters/sqlite-seat-inventory-facts.js";
import { SqlitePsProjectionFacts } from "../src/adapters/sqlite-ps-projection-facts.js";
import { SqlitePersonaLaunchWriter } from "../src/adapters/sqlite-persona-launch-writer.js";
import { SqliteSeatRotationStore, composeSeatAttentionReconciler, rebindAndVerifyPaneIdentityOverSqlite } from "../src/adapters/sqlite-seat-attention-reconciler.js";
import { sqliteSeatLifecycleStore } from "../src/adapters/sqlite-seat-lifecycle-ports.js";
import { SqlitePendingRenewal } from "../src/adapters/sqlite-pending-renewal.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { SqlitePackageRepository } from "../src/adapters/sqlite-package-repository.js";
import { SqliteInstallRepository, composePackageInstallService } from "../src/adapters/sqlite-install-repository.js";
import { SqliteBootstrapRecords } from "../src/adapters/sqlite-bootstrap-records.js";
import { sqliteExternalInstallJournal } from "../src/adapters/sqlite-external-install-journal.js";
import { SqliteRuntimeVerifications } from "../src/adapters/sqlite-runtime-verifications.js";
import {
  composeSeatHandoverPlanner,
  composeSeatHandoverService,
  composeSeatStatusService,
  composeSeatSwitchClientService,
} from "../src/adapters/sqlite-seat-services-composition.js";
import {
  occupantInvalidatorQueue,
  occupantInvalidatorWatchdog,
  sqliteConnectionForOccupantInvalidator,
} from "../src/adapters/occupant-invalidator-ports.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteGuardNodeTargets } from "../src/adapters/sqlite-guard-node-targets.js";
import { SqliteLaunchedPersona } from "../src/adapters/sqlite-launched-persona.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SqliteReconcilerRecords } from "../src/adapters/sqlite-reconciler-records.js";
import { composeSnapshotCapturer } from "../src/adapters/sqlite-snapshot-capturer-composition.js";
import { composeSessionReconciler } from "../src/adapters/sqlite-session-reconciler-composition.js";
import { sqliteSeatHandoverPersistence } from "../src/adapters/sqlite-seat-handover-persistence.js";
import { listWakeSessionsBySeat } from "../src/adapters/sqlite-wake-resolve-composition.js";
import { composePromptStateReader } from "../src/adapters/sqlite-wake-ladder-composition.js";
import { checkedInventoryCaptureOptions } from "../src/adapters/sqlite-inventory-capture-guard.js";
import { checkedGenerationIdentity } from "../src/adapters/sqlite-seat-identity-guard.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { createApp } from "../src/server.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionReconciler, type SessionReconcilerStorage } from "../src/domain/session-reconciler.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import type { SnapshotCaptureStore } from "../src/domain/snapshot-capture-store.js";
import type { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import type { CheckpointStore } from "../src/domain/checkpoint-store.js";
import type { ContinuityStates } from "../src/domain/continuity-states.js";
import type { PodRepository } from "../src/domain/pod-repository.js";
import { RigTeardownOrchestrator, type RigTeardownStorage } from "../src/domain/rig-teardown.js";
import { SeatInventoryService, type SeatInventory } from "../src/domain/node-inventory.js";
import { PsProjectionService, type PsProjectionFacts } from "../src/domain/ps-projection.js";
import type { SeatInventoryFacts } from "../src/domain/seat/seat-inventory-facts.js";
import type { SeatWriter } from "../src/domain/seat/seat-writer.js";
import type { SeatIdentityReader } from "../src/domain/seat/seat-reader.js";
import type { PersonaLaunchWriter } from "../src/domain/persona-release-drift.js";
import type { SeatRotationStore } from "../src/domain/seat-attention-reconciler.js";
import { InMemoryLaunchLedger, LaunchGenerations } from "../src/domain/launch-ledger.js";
import { EventBus } from "../src/domain/event-bus.js";
import { UNAVAILABLE_SESSION_RECORDS, type SessionRecords } from "../src/domain/session-records.js";
import type { SessionNameLookup } from "../src/domain/session-name-lookup.js";
import type { DiscoveryRepository } from "../src/domain/discovery-repository.js";
import type { ResumeTokenFacts } from "../src/domain/agent-images/resume-token-facts.js";
import type { ShadowCapture } from "../src/domain/shadow-capture.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { seatId } from "../src/domain/seat/seat.js";
import type { OutboxCustody } from "../src/domain/outbox-handler.js";
import type { SeatMessages } from "../src/domain/seat-messaging/message-store.js";
import type { QueuedMessageReader } from "../src/domain/seat-messaging/queued-messages.js";
import type { SeatDeliveryGuardStorage } from "../src/domain/seat-delivery-guard.js";
import type { QueueTransitionTelemetry } from "../src/domain/finite-telemetry.js";
import type { QueueItems } from "../src/domain/queue-items.js";
import type { QueueTransitions } from "../src/domain/queue-transition-log.js";
import type { QueueWakes } from "../src/domain/queue/queue-wake-repository.js";
import type { WaitingRecoveryOwner } from "../src/domain/queue/queue-waiting.js";
import type { WatchdogJobs } from "../src/domain/watchdog-jobs.js";
import type { WorkflowInstances } from "../src/domain/workflow/workflow-instances.js";
import type { WorkflowSpecs } from "../src/domain/workflow/workflow-specs.js";
import type { WorkflowStepTrails } from "../src/domain/workflow/workflow-step-trails.js";
import { WorkflowInstanceStore } from "../src/domain/workflow/workflow-instance-store.js";
import { WorkflowStepTrailLog } from "../src/domain/workflow/workflow-step-trail-log.js";
import { MissionControlActionLog, type MissionControlActionStore } from "../src/domain/mission-control/mission-control-action-log.js";
import { SeatDeliveryGuard } from "../src/domain/seat-delivery-guard.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { inventoryOver, refusingSeatInventory } from "./helpers/seat-inventory.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { testHostRegistryPath, fixedHostEnvironment } from "./helpers/host-environment.js";
import { createTestApp } from "./helpers/test-app.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";

import { censusTimeout } from "./helpers/wait-timeout.js";
// workspaces-8or4: this census costs 11.9 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(11_900) });

const DAEMON_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DOMAIN_DIR = join(DAEMON_ROOT, "src", "domain");

const FORBIDDEN_PREDICATE_NAME =
  /^(sharesConnection|isConnectionShared|serves(?:Outbox|Store|Repository|Db|Database)|readsSame|sameConnection)/;

function walkTs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkTs(full, out);
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

function propertyNameText(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
    return name.text;
  }
  return undefined;
}

function findConnectionIdentityDeclarations(sourceText: string, fileName: string): string[] {
  const sf = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const hits: string[] = [];

  function visit(node: ts.Node): void {
    if (
      ts.isMethodSignature(node) ||
      ts.isPropertySignature(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isPropertyDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isPropertyAssignment(node)
    ) {
      const name = propertyNameText(node.name);
      if (name && FORBIDDEN_PREDICATE_NAME.test(name)) {
        const { line } = sf.getLineAndCharacterOfPosition(node.name.getStart(sf));
        hits.push(`${fileName}:${String(line + 1)}:${name}`);
      }
    } else if (ts.isShorthandPropertyAssignment(node)) {
      const name = node.name.text;
      if (FORBIDDEN_PREDICATE_NAME.test(name)) {
        const { line } = sf.getLineAndCharacterOfPosition(node.name.getStart(sf));
        hits.push(`${fileName}:${String(line + 1)}:${name}`);
      }
    } else if (ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal)) {
      const name = node.literal.text;
      if (FORBIDDEN_PREDICATE_NAME.test(name)) {
        const { line } = sf.getLineAndCharacterOfPosition(node.literal.getStart(sf));
        hits.push(`${fileName}:${String(line + 1)}:${name}`);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return hits;
}

describe("workspaces-pocg.30 domain connection/store-identity predicate census (AST ratchet)", () => {
  it("positive controls: catches every declaration form and ignores comments and domain callbacks", () => {
    const planted = [
      "export interface Foo { sharesConnectionWith(h: unknown): boolean; }",
      "export class Bar { isConnectionSharedBy(p: unknown): boolean { return false; } }",
      "export type Baz = { servesOutbox(o: unknown): boolean };",
      "export const obj = { readsSameEventsAs: () => true, sharesConnectionWith: () => true };",
      "export class Getter { get sameConnection(): boolean { return false; } }",
      'export type Picked = Pick<Foo, "sharesConnectionWith">;',
    ].join("\n");
    const hits = findConnectionIdentityDeclarations(planted, "planted.ts");
    expect(hits).toEqual([
      "planted.ts:1:sharesConnectionWith",
      "planted.ts:2:isConnectionSharedBy",
      "planted.ts:3:servesOutbox",
      "planted.ts:4:readsSameEventsAs",
      "planted.ts:4:sharesConnectionWith",
      "planted.ts:5:sameConnection",
      "planted.ts:6:sharesConnectionWith",
    ]);

    const clean = [
      "// sharesConnectionWith is only in a comment",
      "export function auth(sharesRig: () => boolean) { return sharesRig(); }",
      "export interface CleanPort { append(x: string): void; }",
    ].join("\n");
    expect(findConnectionIdentityDeclarations(clean, "clean.ts")).toEqual([]);
  });

  it("scans the full domain/ population (>= 700 files) and asserts ZERO connection/store-identity predicates outright", () => {
    const domainFiles = walkTs(DOMAIN_DIR).sort();
    expect(domainFiles.length).toBeGreaterThanOrEqual(700);

    const allHits: string[] = [];
    for (const full of domainFiles) {
      const rel = relative(DOMAIN_DIR, full).replace(/\\/g, "/");
      allHits.push(...findConnectionIdentityDeclarations(readFileSync(full, "utf8"), rel));
    }

    expect(allHits, "domain/ files must declare zero connection/store-identity predicates (no ratchet/allowlist)").toEqual([]);
  });

  it("P4a: zero same-connection guard throws remain anywhere under src/domain/", () => {
    const domainFiles = walkTs(DOMAIN_DIR).sort();
    expect(domainFiles.length).toBeGreaterThanOrEqual(700);
    const guardSites: string[] = [];
    for (const full of domainFiles) {
      const rel = relative(DOMAIN_DIR, full).replace(/\\/g, "/");
      const text = readFileSync(full, "utf8");
      const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const visit = (node: ts.Node): void => {
        if (ts.isIfStatement(node) && ts.isThrowStatement(ts.isBlock(node.thenStatement) ? (node.thenStatement.statements[0] ?? node.thenStatement) : node.thenStatement)) {
          const exprText = node.expression.getText(sf);
          if (/\b(sharesConnectionWith|isConnectionSharedBy)\b/.test(exprText)) {
            const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            guardSites.push(`${rel}:${String(line + 1)}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
    expect(guardSites).toEqual([]);
  });

  it("all retired domain classes and sentinels (P1..P5) carry no connection-identity methods", () => {
    expect("sharesConnectionWith" in WorkflowInstanceStore.prototype).toBe(false);
    expect("isConnectionSharedBy" in WorkflowInstanceStore.prototype).toBe(false);
    expect("sharesConnectionWith" in WorkflowStepTrailLog.prototype).toBe(false);
    expect("isConnectionSharedBy" in WorkflowStepTrailLog.prototype).toBe(false);
    expect("sharesConnectionWith" in MissionControlActionLog.prototype).toBe(false);
    expect("isConnectionSharedBy" in MissionControlActionLog.prototype).toBe(false);
    expect("servesOutbox" in SeatDeliveryGuard.prototype).toBe(false);
    expect("sharesConnectionWith" in SeatDeliveryGuard.prototype).toBe(false);
    expect("isConnectionSharedBy" in SeatDeliveryGuard.prototype).toBe(false);
    expect("servesOutbox" in SessionTransport.prototype).toBe(false);
    expect("sharesConnectionWith" in SessionTransport.prototype).toBe(false);
    expect("isConnectionSharedBy" in SessionTransport.prototype).toBe(false);
    expect("sharesConnectionWith" in SessionRegistry.prototype).toBe(false);
    expect("isConnectionSharedBy" in SessionRegistry.prototype).toBe(false);
    expect("sharesConnectionWith" in SessionReconciler.prototype).toBe(false);
    expect("isConnectionSharedBy" in SessionReconciler.prototype).toBe(false);
    expect("sharesConnectionWith" in LaunchGenerations.prototype).toBe(false);
    expect("isConnectionSharedBy" in LaunchGenerations.prototype).toBe(false);
    expect("sharesConnectionWith" in UNAVAILABLE_SESSION_RECORDS).toBe(false);
    expect("isConnectionSharedBy" in UNAVAILABLE_SESSION_RECORDS).toBe(false);
    expect("sharesConnectionWith" in UNAVAILABLE_SESSION_RECORDS.sessionNameLookup).toBe(false);
    expect("sharesConnectionWith" in SnapshotCapture.prototype).toBe(false);
    expect("isConnectionSharedBy" in SnapshotCapture.prototype).toBe(false);
    expect("sharesConnectionWith" in RigTeardownOrchestrator.prototype).toBe(false);
    expect("isConnectionSharedBy" in RigTeardownOrchestrator.prototype).toBe(false);
    expect("sharesConnectionWith" in SeatInventoryService.prototype).toBe(false);
    expect("isConnectionSharedBy" in SeatInventoryService.prototype).toBe(false);
    expect("sharesConnectionWith" in PsProjectionService.prototype).toBe(false);
    expect("isConnectionSharedBy" in PsProjectionService.prototype).toBe(false);
    expect("sharesConnectionWith" in NativePermissionStore.prototype).toBe(false);
    expect("isConnectionSharedBy" in NativePermissionStore.prototype).toBe(false);
    expect("sharesConnectionWith" in DefaultOccupantInvalidator.prototype).toBe(false);
    expect("isConnectionSharedBy" in DefaultOccupantInvalidator.prototype).toBe(false);
    expect("sharesConnectionWith" in BootstrapRepository.prototype).toBe(false);
    expect("isConnectionSharedBy" in BootstrapRepository.prototype).toBe(false);
    expect("sharesConnectionWith" in ExternalInstallExecutor.prototype).toBe(false);
    expect("isConnectionSharedBy" in ExternalInstallExecutor.prototype).toBe(false);
    expect("sharesConnectionWith" in RuntimeVerifier.prototype).toBe(false);
    expect("isConnectionSharedBy" in RuntimeVerifier.prototype).toBe(false);
  });

  it("sqlite-connection-identity fails closed on unknown/non-object instances and unifies all S32 + P1..P5 SQLite adapters", () => {
    const dbA = createDb();
    const dbB = createDb();
    migrate(dbA, ALL_MIGRATIONS);
    migrate(dbB, ALL_MIGRATIONS);
    try {
      const unknown = {};
      const unknownConn = sqliteConnectionOf(unknown);
      expect(sqliteDbFor(unknown)).toBeUndefined();
      expect(unknownConn.sharesConnectionWith(dbA)).toBe(false);
      expect(unknownConn.sharesConnectionWith(undefined)).toBe(false);
      expect(unknownConn.sharesConnectionWith(null)).toBe(false);
      expect(unknownConn.isConnectionSharedBy(sqliteConnectionOf({}))).toBe(false);
      expect(unknownConn.isConnectionSharedBy(sqliteConnectionOf(UNAVAILABLE_SESSION_RECORDS))).toBe(false);
      expect(sqliteConnectionOf(UNAVAILABLE_SESSION_RECORDS).isConnectionSharedBy(unknownConn)).toBe(false);
      expect(sqliteConnectionOf(UNAVAILABLE_SESSION_RECORDS.sessionNameLookup).isConnectionSharedBy(unknownConn)).toBe(false);
      expect(unknownConn.isConnectionSharedBy({ sharesConnectionWith: () => true })).toBe(false);
      for (const nonObj of [undefined, null, "db", 42]) {
        expect(sqliteConnectionOf(nonObj).sharesConnectionWith(dbA)).toBe(false);
        expect(sqliteConnectionOf(nonObj).isConnectionSharedBy({ sharesConnectionWith: () => true })).toBe(false);
      }

      const bound = {};
      bindSqliteConnection(bound, dbA);
      expect(sqliteDbFor(bound)).toBe(dbA);
      expect(sqliteConnectionOf(bound).sharesConnectionWith(dbA)).toBe(true);
      expect(sqliteConnectionOf(bound).sharesConnectionWith(dbB)).toBe(false);
      expect(unknownConn.isConnectionSharedBy(sqliteConnectionOf(bound))).toBe(false);
      expect(sqliteConnectionOf(bound).isConnectionSharedBy(unknownConn)).toBe(false);

      // Exact UNAVAILABLE_SESSION_RECORDS sentinels share with real adapters, while clones and unknown peers fail closed.
      expect(sqliteConnectionOf(UNAVAILABLE_SESSION_RECORDS).sharesConnectionWith(dbA)).toBe(true);
      expect(sqliteConnectionOf(UNAVAILABLE_SESSION_RECORDS.sessionNameLookup).sharesConnectionWith(dbA)).toBe(true);
      expect(sqliteConnectionOf(UNAVAILABLE_SESSION_RECORDS).isConnectionSharedBy(sqliteConnectionOf(bound))).toBe(true);
      expect(sqliteConnectionOf(bound).isConnectionSharedBy(sqliteConnectionOf(UNAVAILABLE_SESSION_RECORDS))).toBe(true);
      const unavailableClone = { ...UNAVAILABLE_SESSION_RECORDS };
      const unavailableLookupClone = { ...UNAVAILABLE_SESSION_RECORDS.sessionNameLookup };
      expect(sqliteConnectionOf(unavailableClone).sharesConnectionWith(dbA)).toBe(false);
      expect(sqliteConnectionOf(unavailableLookupClone).sharesConnectionWith(dbA)).toBe(false);
      expect(sqliteConnectionOf(bound).isConnectionSharedBy(sqliteConnectionOf(unavailableClone))).toBe(false);
      expect(sqliteConnectionOf(unavailableClone).isConnectionSharedBy(sqliteConnectionOf(bound))).toBe(false);

      // SqliteResumeTokenFacts bound with a split-connection lookup must remain unbound (fail closed).
      const splitResumeFacts = new SqliteResumeTokenFacts(dbA, new SqliteSessionNameLookup(dbB));
      expect(sqliteConnectionOf(splitResumeFacts).sharesConnectionWith(dbA)).toBe(false);
      expect(sqliteConnectionOf(splitResumeFacts).sharesConnectionWith(dbB)).toBe(false);
      expect(sqliteConnectionOf(bound).isConnectionSharedBy(sqliteConnectionOf(splitResumeFacts))).toBe(false);

      // One identity mechanism covers S32, P1, P2a, P2b, and P3a SQLite adapters.
      const onA = [
        new SqliteRigEventLog(dbA),
        new SqliteSeatStartupFacts(dbA),
        new SqliteWorkflowSpecs(dbA),
        new SqliteWorkflowInstances(dbA),
        new SqliteWorkflowStepTrails(dbA),
        new SqliteQueueTransitionTelemetry(dbA),
        new SqliteQueueItems(dbA),
        new SqliteQueueTransitions(dbA),
        new SqliteQueueWakes(dbA),
        new SqliteWaitingRecoveryOwner(dbA),
        new SqliteWatchdogJobs(dbA, systemClock),
        new SqliteMissionControlActionStore(dbA),
        new OutboxHandler(dbA),
        new MessageStore(dbA),
        new SqliteSeatDeliveryGuardStorage(dbA),
        new SqliteQueuedMessages(dbA),
        new SqliteSessionRecords(dbA),
        new SqliteSessionNameLookup(dbA),
        new SqliteSessionReconcilerStorage(dbA),
        new SqliteDiscoveryRepository(dbA),
        new SqliteResumeTokenFacts(dbA, new SqliteSessionNameLookup(dbA)),
        new SqliteSnapshotRepository(dbA),
        new SqliteSnapshotCaptureStore(dbA),
        new SqliteCheckpointStore(dbA),
        new SqliteContinuityStates(dbA),
        new SqlitePodRepository(dbA),
        new SqliteRigTeardownStorage(dbA),
        new SqliteSeatInventoryFacts(dbA, new SqliteSeatReader(dbA)),
        new SqliteSeatReader(dbA),
        new SqliteSeatWriter(dbA, new SessionRegistry(new SqliteSessionRecords(dbA))),
        new SqlitePsProjectionFacts(dbA),
        new SqlitePersonaLaunchWriter(dbA),
        new SqliteSeatRotationStore(dbA),
        new SqliteAppliedLaunchObservations(dbA),
        new SqliteNativePermissionRecords(dbA),
        new SqliteProjectionManifest(dbA),
        new SqlitePendingRenewal(dbA),
        new SqliteStartupContextWriter(dbA),
        new SqlitePackageRepository(dbA),
        new SqliteInstallRepository(dbA),
        new SqliteBootstrapRecords(dbA),
        sqliteExternalInstallJournal(dbA),
        new SqliteRuntimeVerifications(dbA),
      ];
      const onB = [
        new SqliteRigEventLog(dbB),
        new SqliteSeatStartupFacts(dbB),
        new SqliteWorkflowSpecs(dbB),
        new SqliteWorkflowInstances(dbB),
        new SqliteWorkflowStepTrails(dbB),
        new SqliteQueueTransitionTelemetry(dbB),
        new SqliteQueueItems(dbB),
        new SqliteQueueTransitions(dbB),
        new SqliteQueueWakes(dbB),
        new SqliteWaitingRecoveryOwner(dbB),
        new SqliteWatchdogJobs(dbB, systemClock),
        new SqliteMissionControlActionStore(dbB),
        new OutboxHandler(dbB),
        new MessageStore(dbB),
        new SqliteSeatDeliveryGuardStorage(dbB),
        new SqliteQueuedMessages(dbB),
        new SqliteSessionRecords(dbB),
        new SqliteSessionNameLookup(dbB),
        new SqliteSessionReconcilerStorage(dbB),
        new SqliteDiscoveryRepository(dbB),
        new SqliteResumeTokenFacts(dbB, new SqliteSessionNameLookup(dbB)),
        new SqliteSnapshotRepository(dbB),
        new SqliteSnapshotCaptureStore(dbB),
        new SqliteCheckpointStore(dbB),
        new SqliteContinuityStates(dbB),
        new SqlitePodRepository(dbB),
        new SqliteRigTeardownStorage(dbB),
        new SqliteSeatInventoryFacts(dbB, new SqliteSeatReader(dbB)),
        new SqliteSeatReader(dbB),
        new SqliteSeatWriter(dbB, new SessionRegistry(new SqliteSessionRecords(dbB))),
        new SqlitePsProjectionFacts(dbB),
        new SqlitePersonaLaunchWriter(dbB),
        new SqliteSeatRotationStore(dbB),
        new SqliteAppliedLaunchObservations(dbB),
        new SqliteNativePermissionRecords(dbB),
        new SqliteProjectionManifest(dbB),
        new SqlitePendingRenewal(dbB),
        new SqliteStartupContextWriter(dbB),
        new SqlitePackageRepository(dbB),
        new SqliteInstallRepository(dbB),
        new SqliteBootstrapRecords(dbB),
        sqliteExternalInstallJournal(dbB),
        new SqliteRuntimeVerifications(dbB),
      ];
      for (const adapter of onA) {
        expect(sqliteConnectionOf(adapter).sharesConnectionWith(dbA)).toBe(true);
        expect(sqliteConnectionOf(adapter).sharesConnectionWith(dbB)).toBe(false);
        expect(sqliteConnectionOf(adapter).isConnectionSharedBy(sqliteConnectionOf(bound))).toBe(true);
        expect(sqliteConnectionOf(adapter).isConnectionSharedBy(unknownConn)).toBe(false);
      }
      for (const adapter of onB) {
        expect(sqliteConnectionOf(adapter).sharesConnectionWith(dbA)).toBe(false);
        expect(sqliteConnectionOf(adapter).sharesConnectionWith(dbB)).toBe(true);
        expect(sqliteConnectionOf(adapter).isConnectionSharedBy(sqliteConnectionOf(bound))).toBe(false);
      }

      // sqliteConnectionForSeatInventory unwraps SeatInventoryService to its facts port and fails closed on unknown facts/fakes.
      const invA = inventoryOver(dbA);
      const invB = inventoryOver(dbB);
      const invUnknownFacts = new SeatInventoryService({ attachCommand: seatAttachCommand, facts: stubOf<SeatInventoryFacts>({}) });
      const invUnboundFake = refusingSeatInventory();
      expect(sqliteConnectionForSeatInventory(invA).sharesConnectionWith(dbA)).toBe(true);
      expect(sqliteConnectionForSeatInventory(invA).sharesConnectionWith(dbB)).toBe(false);
      expect(sqliteConnectionForSeatInventory(invB).sharesConnectionWith(dbA)).toBe(false);
      expect(sqliteConnectionForSeatInventory(invUnknownFacts).sharesConnectionWith(dbA)).toBe(false);
      expect(sqliteConnectionForSeatInventory(invUnboundFake).sharesConnectionWith(dbA)).toBe(false);
      expect(sqliteConnectionForSeatInventory(refusingSeatInventory(dbA)).sharesConnectionWith(dbA)).toBe(true);

      // sqliteConnectionForOccupantInvalidator checks all present durable participants and fails closed on split or unknown ones.
      const queueA = composeQueueRepository(dbA, new EventBus(new SqliteRigEventLog(dbA)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const queueB = composeQueueRepository(dbB, new EventBus(new SqliteRigEventLog(dbB)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const invDeps = { enforcer: { invalidateOccupant() { return; } }, contextUsage: { invalidateOccupantSidecar() { return; } } };
      const validInvA = new DefaultOccupantInvalidator({
        ...invDeps,
        watchdog: occupantInvalidatorWatchdog(new SqliteWatchdogJobs(dbA, systemClock)),
        queue: occupantInvalidatorQueue(queueA),
      });
      const splitInv = new DefaultOccupantInvalidator({
        ...invDeps,
        watchdog: occupantInvalidatorWatchdog(new SqliteWatchdogJobs(dbA, systemClock)),
        queue: occupantInvalidatorQueue(queueB),
      });
      const unknownWatchdogInv = new DefaultOccupantInvalidator({
        ...invDeps,
        watchdog: { dropArmedByRegisteringGeneration: () => 0 },
        queue: occupantInvalidatorQueue(queueA),
      });
      const unknownQueueInv = new DefaultOccupantInvalidator({
        ...invDeps,
        watchdog: occupantInvalidatorWatchdog(new SqliteWatchdogJobs(dbA, systemClock)),
        queue: { releaseClaimsByGeneration: () => 0 },
      });
      expect(sqliteConnectionForOccupantInvalidator(validInvA).sharesConnectionWith(dbA)).toBe(true);
      expect(sqliteConnectionForOccupantInvalidator(validInvA).sharesConnectionWith(dbB)).toBe(false);
      expect(sqliteConnectionForOccupantInvalidator(splitInv).sharesConnectionWith(dbA)).toBe(false);
      expect(sqliteConnectionForOccupantInvalidator(splitInv).sharesConnectionWith(dbB)).toBe(false);
      expect(sqliteConnectionForOccupantInvalidator(unknownWatchdogInv).sharesConnectionWith(dbA)).toBe(false);
      expect(sqliteConnectionForOccupantInvalidator(unknownQueueInv).sharesConnectionWith(dbA)).toBe(false);
      expect(sqliteConnectionForOccupantInvalidator({ invalidateRetiringOccupant() { return; } }).sharesConnectionWith(dbA)).toBe(false);
      expect(sqliteConnectionForOccupantInvalidator(new DefaultOccupantInvalidator(invDeps)).sharesConnectionWith(dbA)).toBe(true);
    } finally {
      dbA.close();
      dbB.close();
    }
  });

  it("threat-line fail-closed pin: every P1 guard refuses an unregistered/unknown instance with verbatim error text", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const unknownTelemetry = stubOf<QueueTransitionTelemetry>({});
      const unknownSpecs = stubOf<WorkflowSpecs>({});
      const unknownInstances = stubOf<WorkflowInstances>({});
      const unknownTrails = stubOf<WorkflowStepTrails>({});
      const sessionNames = new SqliteSessionNameLookup(db);
      const queueItems = new SqliteQueueItems(db);
      const watchdogJobs = new SqliteWatchdogJobs(db, systemClock);
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const queueRepo = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const validSpecs = new SqliteWorkflowSpecs(db);
      const validInstances = new SqliteWorkflowInstances(db);
      const validTrails = new SqliteWorkflowStepTrails(db);

      expect(() => new SqliteTelemetryHistoryFacts(db, unknownTelemetry)).toThrow("telemetry_queue_source_unavailable");
      expect(() => { assertSqliteQueuePortsShare(db, { ...sqliteQueuePorts(db), telemetry: unknownTelemetry }); }).toThrow(
        "QueueRepository: queuePorts.telemetry must share the repository's database connection",
      );
      expect(() => composeWorkflowKeepalivePolicy({ clock: systemClock, db, queueItems, watchdogJobs, workflowInstances: unknownInstances })).toThrow(
        "makeWorkflowKeepalivePolicy: workflowInstances must read the same database connection as db",
      );
      expect(() => new SqliteOperatingPostureRecords(db, { sessionNames, items: queueItems, workflowInstances: unknownInstances })).toThrow(
        "OperatingPostureService: workflowInstances must read the same database connection as db",
      );
      expect(() => new SqliteSliceDetailRigs(db, { items: queueItems, workflowInstances: unknownInstances })).toThrow(
        "SliceDetailProjector: workflowInstances must read the same database connection as db",
      );
      expect(() => new SqliteSliceDetailRigs(db, { items: queueItems, workflowInstances: validInstances, workflowStepTrails: unknownTrails })).toThrow(
        "SliceDetailProjector: workflowStepTrails must read the same database connection as db",
      );

      const baseRuntime = {
        db,
        sessionNames,
        inventory: refusingSeatInventory(db),
        eventBus,
        queueRepo,
        workflowSpecs: validSpecs,
        workflowInstances: validInstances,
        workflowStepTrails: validTrails,
        credentialFiles: NO_CREDENTIAL_FILES,
        hostRegistryPath: testHostRegistryPath,
      };
      expect(() => composeWorkflowRuntime({ clock: clockFrom(() => new Date()), ...baseRuntime, workflowSpecs: unknownSpecs })).toThrow(
        "WorkflowRuntime: workflowSpecs must read the same database connection as db (the spec cache reads workflow_instances to see which versions unfinished work pins)",
      );
      expect(() => composeWorkflowRuntime({ clock: clockFrom(() => new Date()), ...baseRuntime, workflowInstances: unknownInstances })).toThrow(
        "WorkflowRuntime: workflowInstances must be the store of the runtime's own connection (it runs the instance writes inside its transaction on that connection)",
      );
      expect(() => composeWorkflowRuntime({ clock: clockFrom(() => new Date()), ...baseRuntime, workflowStepTrails: unknownTrails })).toThrow(
        "WorkflowRuntime: workflowStepTrails must be the store of the runtime's own connection (it runs the trail appends inside its transaction on that connection)",
      );
    } finally {
      db.close();
    }
  });

  it("threat-line fail-closed pin: P2a guards refuse unregistered/unknown instances with verbatim error text", async () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const unknownItems = stubOf<QueueItems>({});
      const unknownTransitions = stubOf<QueueTransitions>({});
      const unknownWakes = stubOf<QueueWakes>({});
      const unknownRecovery = stubOf<WaitingRecoveryOwner>({});
      const unknownWatchdog = stubOf<WatchdogJobs>({});
      const unknownActionStore = stubOf<MissionControlActionStore>({});

      const sessionNames = new SqliteSessionNameLookup(db);
      const validItems = new SqliteQueueItems(db);
      const validTransitions = new SqliteQueueTransitions(db);
      const validWatchdog = new SqliteWatchdogJobs(db, systemClock);
      const validInstances = new SqliteWorkflowInstances(db);
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const queueRepo = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const validPorts = sqliteQueuePorts(db);

      expect(() => { assertSqliteQueuePortsShare(db, { ...validPorts, items: unknownItems }); }).toThrow(
        "QueueRepository: queuePorts.items must share the repository's database connection",
      );
      expect(() => { assertSqliteQueuePortsShare(db, { ...validPorts, transitions: unknownTransitions }); }).toThrow(
        "QueueRepository: queuePorts.transitions must share the repository's database connection",
      );
      expect(() => { assertSqliteQueuePortsShare(db, { ...validPorts, wakes: unknownWakes }); }).toThrow(
        "QueueRepository: queuePorts.wakes must share the repository's database connection",
      );
      expect(() => { assertSqliteQueuePortsShare(db, { ...validPorts, recoveryOwner: unknownRecovery }); }).toThrow(
        "QueueRepository: queuePorts.recoveryOwner must share the repository's database connection",
      );
      expect(() => { assertSqliteQueuePortsShare(db, { ...validPorts, watchdogJobs: unknownWatchdog }); }).toThrow(
        "QueueRepository: watchdog jobs must use the same database connection as db",
      );
      expect(() => { queueRepo.attachWatchdogJobsRepository(unknownWatchdog); }).toThrow(
        "QueueRepository: watchdog jobs must use the same database connection as db",
      );

      expect(() => new SqliteMissionControlWriteStore({
        db,
        eventBus,
        queueRepo,
        actionLog: new MissionControlActionLog(unknownActionStore),
      })).toThrow(
        "the mission-control action log writes through a different database connection than the write contract's own (deps.db); its appends would fall outside the contract's transaction",
      );

      expect(() => composeViewProjector(db, validTransitions, unknownItems, { clock: systemClock })).toThrow(
        "ViewProjector: Queue items must use the same database connection as db",
      );
      expect(() => composeIdleGateQitemPolicy(stubOf<Parameters<typeof composeIdleGateQitemPolicy>[0]>({ db, watchdogJobs: unknownWatchdog, queueItems: validItems, queueTransitions: validTransitions }))).toThrow(
        "makeIdleGateQitemPolicy: watchdog jobs must use the same database connection as db",
      );
      expect(() => composeIdleGateQitemPolicy(stubOf<Parameters<typeof composeIdleGateQitemPolicy>[0]>({ db, watchdogJobs: validWatchdog, queueItems: unknownItems, queueTransitions: validTransitions }))).toThrow(
        "makeIdleGateQitemPolicy: Queue items must use the same database connection as db",
      );
      expect(() => composeIdleGateQitemPolicy(stubOf<Parameters<typeof composeIdleGateQitemPolicy>[0]>({ db, watchdogJobs: validWatchdog, queueItems: validItems, queueTransitions: unknownTransitions }))).toThrow(
        "makeIdleGateQitemPolicy: Queue transitions must use the same database connection as db",
      );
      expect(() => composeWorkflowKeepalivePolicy({ clock: systemClock, db, queueItems: unknownItems, watchdogJobs: validWatchdog, workflowInstances: validInstances })).toThrow(
        "makeWorkflowKeepalivePolicy: Queue items must share the same database connection as db",
      );
      expect(() => composeWorkflowKeepalivePolicy({ clock: systemClock, db, queueItems: validItems, watchdogJobs: unknownWatchdog, workflowInstances: validInstances })).toThrow(
        "makeWorkflowKeepalivePolicy: watchdog jobs must use the same database connection as db",
      );
      expect(() => composeWatchdogAutoRegistration(db, stubOf<Parameters<typeof composeWatchdogAutoRegistration>[1]>({ jobsRepo: unknownWatchdog }))).toThrow(
        "WatchdogAutoRegistration: watchdog jobs must use the same database connection as db",
      );
      expect(() => new SqliteOperatingPostureRecords(db, { sessionNames, items: unknownItems, workflowInstances: validInstances })).toThrow(
        "OperatingPostureService: items must read the same database connection as db",
      );
      expect(() => new SqliteSliceDetailRigs(db, { items: unknownItems, workflowInstances: validInstances })).toThrow(
        "SliceDetailProjector: items must read the same database connection as db",
      );
      expect(() => new SqliteReviewRecords(db, { queueItems: unknownItems, queueTransitions: validTransitions })).toThrow(
        "ReviewGatherer: Queue items must share the same db handle",
      );
      expect(() => new SqliteReviewRecords(db, { queueItems: validItems, queueTransitions: unknownTransitions })).toThrow(
        "ReviewGatherer: Queue transitions must share the same db handle",
      );
      expect(() => new SqliteSliceIndexes(db, { queueItems: unknownItems })).toThrow(
        "SliceIndexer: Queue items must use the same database connection as db",
      );
      expect(() => countArchivableTransitions(db, { nowIso: "2026-07-08T00:00:00.000Z" }, stubOf<Parameters<typeof countArchivableTransitions>[2]>({}))).toThrow(
        "queue-retention: transition reader uses a different connection",
      );
      expect(() => composeQueueRecoveryOwnsWake(db, validTransitions, unknownItems, null)).toThrow(
        "Queue recovery items must share the wake ladder database connection",
      );
      expect(() => composeReadWakeLadderBackstop(db, new Date(), validTransitions, unknownItems, validPorts.recoveryOwner, sessionNames, mintQitemId("q"))).toThrow(
        "Queue recovery items must share the wake ladder database connection",
      );
      expect(() => composeReadWakeLadderBackstop(db, new Date(), validTransitions, validItems, unknownRecovery, sessionNames, mintQitemId("q"))).toThrow(
        "Queue recovery owner must share the wake ladder database connection",
      );
      const settleStubSpy = vi.fn();
      const tickResult = await composeRunWakeLadderTick(stubOf<Parameters<typeof composeRunWakeLadderTick>[0]>({ clock: queueClock(() => new Date()),
        db,
        queueRepo: stubOf<Parameters<typeof composeRunWakeLadderTick>[0]["queueRepo"]>({
          itemReads: unknownItems,
          settlePumpedWakes: settleStubSpy,
        }),
        log: () => undefined,
      }));
      expect(tickResult).toEqual({
        outcome: "failed",
        actions: [],
        error: "Wake ladder: Queue items must share the ladder database connection",
      });
      expect(settleStubSpy).not.toHaveBeenCalled();

      // Before-write pin (same try/catch blind spot as rebindAndVerifyPaneIdentityOverSqlite):
      // a live split-DB QueueRepository must be refused BEFORE runWakeLadderTick executes settlePumpedWakes().
      const splitWakeDb = createDb();
      migrate(splitWakeDb, ALL_MIGRATIONS);
      try {
        const splitQueueRepo = composeQueueRepository(splitWakeDb, new EventBus(new SqliteRigEventLog(splitWakeDb)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
        const splitSettleSpy = vi.spyOn(splitQueueRepo, "settlePumpedWakes");
        const splitTickResult = await composeRunWakeLadderTick({ clock: queueClock(() => new Date()),
          db,
          queueRepo: splitQueueRepo,
          log: () => undefined,
        });
        expect(splitTickResult).toEqual({
          outcome: "failed",
          actions: [],
          error: "Wake ladder: Queue items must share the ladder database connection",
        });
        expect(splitSettleSpy).not.toHaveBeenCalled();
      } finally {
        splitWakeDb.close();
      }
      expect(() => composeEnsureStuckExceptionItem(stubOf<Parameters<typeof composeEnsureStuckExceptionItem>[0]>({
        db,
        queueRepo: stubOf<Parameters<typeof composeEnsureStuckExceptionItem>[0]["queueRepo"]>({ itemReads: unknownItems }),
      }))).toThrow("Stuck exception: Queue items must share the exception database connection");
      expect(() => composeMissionControlFleetCliCapability(stubOf<Parameters<typeof composeMissionControlFleetCliCapability>[0]>({
        db,
        queueItems: unknownItems,
      }))).toThrow("MissionControlFleetCliCapability: Queue items must share the same db handle");
    } finally {
      db.close();
    }
  });

  it("threat-line fail-closed pin: P2b guards refuse unregistered/unknown instances with verbatim error text", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const unknownOutbox = stubOf<OutboxCustody>({});
      const unknownSeatMessages = stubOf<SeatMessages>({});
      const unknownQueuedMessages = stubOf<QueuedMessageReader>({});
      const unknownGuardStorage = stubOf<SeatDeliveryGuardStorage>({});
      const validOutboxPorts = testOutboxPorts(db);
      const validEventLog = new SqliteRigEventLog(db);
      const validSessionNames = new SqliteSessionNameLookup(db);
      const eventBus = new EventBus(validEventLog);
      const queueRepo = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const composedRig = composeRigRepository(db);
      const sessionRecords = new SqliteSessionRecords(db);
      const sessionRegistry = new SessionRegistry(sessionRecords);
      const tmux = new TmuxAdapter(() => Promise.resolve(""));

      expect(() => { assertSqliteOutboxPortsShare(db, { ...validOutboxPorts, outbox: unknownOutbox }, "Owner"); }).toThrow(
        "Owner requires outboxPorts bound to the SAME database connection as its own db: a split DB breaks the atomic outbox writes",
      );
      expect(() => { assertSqliteOutboxPortsShare(db, { ...validOutboxPorts, seatMessages: unknownSeatMessages }, "Owner"); }).toThrow(
        "Owner requires outboxPorts bound to the SAME database connection as its own db: a split DB breaks the atomic outbox writes",
      );
      expect(() => composeMessageLedger(db, unknownOutbox)).toThrow(
        "MessageLedger requires an OutboxCustody bound to the SAME database connection as its own db: a split DB breaks the atomic accept",
      );
      expect(() => { assertNativeInboxConnections(db, { sessionNames: validSessionNames, eventLog: validEventLog, outbox: unknownOutbox }); }).toThrow(
        "ClaudeNativeInbox requires an OutboxCustody bound to the SAME database connection as deps.db: a split DB breaks the atomic native send",
      );
      expect(() => { queueRepo.attachOutbox(unknownOutbox, validOutboxPorts.seatDirectory); }).toThrow(
        "attachOutbox requires an OutboxHandler bound to the SAME database connection as the queue repository — a split DB breaks the atomic close+intent seam",
      );

      const baseTransportDeps = {
        seatHistory: testSeatHistory(db),
        seatInventoryFacts: testSeatInventoryFacts(db),
        seatWriter: new SqliteSeatWriter(db, sessionRegistry),
        host: fixedHostEnvironment(),
        tmuxAdapter: tmux,
        sessionRecords,
        outboxPorts: validOutboxPorts,
        sleep: async () => { await Promise.resolve(); },
      };
      expect(() => composeSessionTransport(composedRig, { clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, ...baseTransportDeps, outboxPorts: { ...validOutboxPorts, outbox: unknownOutbox } })).toThrow(
        "SessionTransport requires outboxPorts bound to the SAME database connection as its own db: a split DB breaks the atomic outbox writes",
      );
      expect(() => composeSessionTransport(composedRig, { clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, ...baseTransportDeps, outboxPorts: { ...validOutboxPorts, seatMessages: unknownSeatMessages } })).toThrow(
        "SessionTransport requires outboxPorts bound to the SAME database connection as its own db: a split DB breaks the atomic outbox writes",
      );

      // createApp guards: unknown instances fail closed in both directions (real vs unknown, unknown vs real, unknown vs unknown).
      const setup = createTestApp(db, { tmux });
      const unknownGuard = new SeatDeliveryGuard(unknownGuardStorage, () => null, new NodeDeliveryLeaseScope(), systemClock);
      const tmuxWithUnknownGuard = new TmuxAdapter(() => Promise.resolve(""));
      tmuxWithUnknownGuard.deliveryGuard = unknownGuard;
      const setupUnknownGuard = createTestApp(db, { tmux: tmuxWithUnknownGuard });
      expect(() => createApp({ ...setupUnknownGuard.appDependencies, outboxHandler: new OutboxHandler(db) })).toThrow(
        "createApp: deliveryGuard and outboxHandler must share the same db handle",
      );
      expect(() => createApp({ ...setupUnknownGuard.appDependencies, outboxHandler: unknownOutbox })).toThrow(
        "createApp: deliveryGuard and outboxHandler must share the same db handle",
      );
      const tmuxWithValidGuard = new TmuxAdapter(() => Promise.resolve(""));
      tmuxWithValidGuard.deliveryGuard = composeSeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
      const setupValidGuard = createTestApp(db, { tmux: tmuxWithValidGuard });
      expect(() => createApp({ ...setupValidGuard.appDependencies, outboxHandler: unknownOutbox })).toThrow(
        "createApp: deliveryGuard and outboxHandler must share the same db handle",
      );

      const transportWithUnknownOutbox = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock,
        ...baseTransportDeps,
        rigRepo: composedRig.repository,
        outboxPorts: { ...validOutboxPorts, outbox: unknownOutbox },
      });
      expect(() => createApp({ ...setup.appDependencies, sessionTransport: transportWithUnknownOutbox, outboxHandler: new OutboxHandler(db) })).toThrow(
        "createApp: sessionTransport and outboxHandler must share the same db handle",
      );
      expect(() => createApp({ ...setup.appDependencies, sessionTransport: transportWithUnknownOutbox, outboxHandler: unknownOutbox })).toThrow(
        "createApp: sessionTransport and outboxHandler must share the same db handle",
      );
      const validTransport = composeSessionTransport(composedRig, { ...baseTransportDeps, clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock });
      expect(() => createApp({ ...setup.appDependencies, sessionTransport: validTransport, outboxHandler: unknownOutbox })).toThrow(
        "createApp: sessionTransport and outboxHandler must share the same db handle",
      );

      expect(() => createApp({ ...setup.appDependencies, outboxHandler: new OutboxHandler(db), seatMessages: unknownSeatMessages })).toThrow(
        "createApp: seatMessages and outboxHandler must share the same db handle",
      );
      expect(() => createApp({ ...setup.appDependencies, outboxHandler: unknownOutbox, seatMessages: new MessageStore(db) })).toThrow(
        "createApp: seatMessages and outboxHandler must share the same db handle",
      );
      expect(() => createApp({ ...setup.appDependencies, outboxHandler: unknownOutbox, seatMessages: unknownSeatMessages })).toThrow(
        "createApp: seatMessages and outboxHandler must share the same db handle",
      );
      expect(() => createApp({ ...setup.appDependencies, outboxHandler: new OutboxHandler(db), queuedMessages: unknownQueuedMessages })).toThrow(
        "createApp: queuedMessages and outboxHandler must share the same db handle",
      );
      expect(() => createApp({ ...setup.appDependencies, outboxHandler: unknownOutbox, queuedMessages: new SqliteQueuedMessages(db) })).toThrow(
        "createApp: queuedMessages and outboxHandler must share the same db handle",
      );
      expect(() => createApp({ ...setup.appDependencies, outboxHandler: unknownOutbox, queuedMessages: unknownQueuedMessages })).toThrow(
        "createApp: queuedMessages and outboxHandler must share the same db handle",
      );
    } finally {
      db.close();
    }
  });

  it("threat-line fail-closed pin: P3a guards refuse unregistered/unknown instances with verbatim error text", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const unknownSessionNames = stubOf<SessionNameLookup>({});
      const unknownSessionRecords = stubOf<SessionRecords>({ sessionNameLookup: unknownSessionNames });
      const unknownSessionRegistry = new SessionRegistry(unknownSessionRecords);
      const unknownDiscoveryRepo = stubOf<DiscoveryRepository>({});
      const unknownResumeFacts = stubOf<ResumeTokenFacts>({});
      const unknownReconcilerStorage = stubOf<SessionReconcilerStorage>({});
      const unknownLaunchGenerations = new LaunchGenerations({
        records: unknownSessionRecords,
        ledger: new InMemoryLaunchLedger(),
        ids: { next: () => "gen-1" },
      });

      const validEventLog = new SqliteRigEventLog(db);
      const eventBus = new EventBus(validEventLog);
      const composedRig = composeRigRepository(db);
      const sessionRecords = new SqliteSessionRecords(db);
      const sessionRegistry = new SessionRegistry(sessionRecords);
      const validSessionNames = new SqliteSessionNameLookup(db);
      const validDiscoveryRepo = new SqliteDiscoveryRepository(db);
      const validSeatWriter = new SqliteSeatWriter(db, sessionRegistry);
      const validOutboxPorts = testOutboxPorts(db);
      const tmux = new TmuxAdapter(() => Promise.resolve(""));

      expect(() => new SqliteAgentActivitySessions(db, unknownSessionNames)).toThrow(
        "AgentActivityStore: session names must share the same database connection",
      );
      expect(() => new SqliteGuardNodeTargets(db, unknownSessionRecords)).toThrow(
        "SqliteGuardNodeTargets: session records must share the same database connection",
      );
      expect(() => new SqliteLaunchedPersona(db, unknownSessionRecords)).toThrow(
        "SqliteLaunchedPersona: sessionRecords must share the same db handle",
      );
      expect(() => new SqliteSeatReader(db, unknownSessionRecords)).toThrow(
        "SqliteSeatReader: session records must share the database connection",
      );
      expect(() => new SqliteSeatWriter(db, unknownSessionRegistry)).toThrow(
        "SqliteSeatWriter: the SessionRegistry is on a different connection than the writer; its status writes would escape the writer's transaction",
      );
      expect(() => new SqliteReconcilerRecords(db, unknownSessionRecords)).toThrow(
        "Reconciler: sessionRecords must share the same db handle",
      );
      expect(() => new SqliteResumeTokenFacts(db, unknownSessionNames).session("seat@rig")).toThrow(
        "resume-token discovery: session names must share the same database connection",
      );
      const stubImageLibrary = stubOf<Parameters<typeof composeSnapshotCapturer>[0]["agentImageLibrary"]>({});
      expect(() => composeSnapshotCapturer({
        db, sessionNames: unknownSessionNames, resumeFacts: new SqliteResumeTokenFacts(db, validSessionNames),
        agentImageLibrary: stubImageLibrary, targetRoot: "/tmp",
        clock: systemClock,
      })).toThrow("SnapshotCapturer: session names must share the same database connection");
      expect(() => composeSnapshotCapturer({
        db, sessionNames: validSessionNames, resumeFacts: unknownResumeFacts,
        agentImageLibrary: stubImageLibrary, targetRoot: "/tmp",
        clock: systemClock,
      })).toThrow("SnapshotCapturer: resume facts must share the same database connection");

      expect(() => { assertSqliteQueuePortsShare(db, { ...sqliteQueuePorts(db), sessionNames: unknownSessionNames }); }).toThrow(
        "QueueRepository: queuePorts.sessionNames must share the repository's database connection",
      );
      expect(() => { assertNativeInboxConnections(db, {
        sessionNames: unknownSessionNames, eventLog: validEventLog, outbox: validOutboxPorts.outbox,
      }); }).toThrow("ClaudeNativeInbox: session names must read the same database connection as db");
      expect(() => listWakeSessionsBySeat(db, unknownSessionNames, "seat@rig")).toThrow(
        "Wake session names must share the database connection",
      );
      expect(() => composePromptStateReader({ db, sessionNames: unknownSessionNames })).toThrow(
        "Prompt state session names must share the database connection",
      );

      const reconcilerDeps = stubOf<Parameters<typeof composeSessionReconciler>[1]>({
        storage: new SqliteSessionReconcilerStorage(db),
        sessionNames: validSessionNames,
        sessionRecords,
        eventBus,
        seatWriter: validSeatWriter,
      });
      expect(() => composeSessionReconciler(composedRig, { ...reconcilerDeps, sessionNames: unknownSessionNames })).toThrow(
        "SessionReconciler: sessionNames must share the same db handle",
      );
      expect(() => composeSessionReconciler(composedRig, { ...reconcilerDeps, sessionRecords: unknownSessionRecords })).toThrow(
        "SessionReconciler: sessionRecords must share the same db handle",
      );

      const handoverFactory = sqliteSeatHandoverPersistence(db);
      const validHandoverDeps = stubOf<Parameters<typeof handoverFactory>[0]>({
        sessionRegistry,
        sessionRecords,
        discoveryRepo: validDiscoveryRepo,
        eventBus,
        launchGenerations: new LaunchGenerations({ records: sessionRecords, ledger: new InMemoryLaunchLedger(), ids: { next: () => "g" } }),
      });
      expect(() => handoverFactory({ ...validHandoverDeps, sessionRegistry: unknownSessionRegistry })).toThrow(
        "SeatHandoverService: sessionRegistry must share the same db handle",
      );
      expect(() => handoverFactory({ ...validHandoverDeps, sessionRecords: unknownSessionRecords })).toThrow(
        "SeatHandoverService: sessionRecords must share the same db handle",
      );
      expect(() => handoverFactory({ ...validHandoverDeps, discoveryRepo: unknownDiscoveryRepo })).toThrow(
        "SeatHandoverService: discoveryRepo must share the same db handle",
      );
      expect(() => handoverFactory({ ...validHandoverDeps, launchGenerations: unknownLaunchGenerations })).toThrow(
        "SeatHandoverService: launchGenerations must share the same db handle",
      );

      const baseTransportDeps = {
        seatHistory: testSeatHistory(db),
        seatInventoryFacts: testSeatInventoryFacts(db),
        seatWriter: validSeatWriter,
        host: fixedHostEnvironment(),
        tmuxAdapter: tmux,
        sessionRecords,
        outboxPorts: validOutboxPorts,
        sleep: async () => { await Promise.resolve(); },
      };
      expect(() => composeSessionTransport(composedRig, { clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, ...baseTransportDeps, sessionRecords: unknownSessionRecords })).toThrow(
        "SessionTransport: sessionNameLookup must share the same db handle",
      );
      expect(() => composeSessionTransport(composedRig, { clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock,
        ...baseTransportDeps,
        sessionRecords: stubOf<SessionRecords>({ sessionNameLookup: validSessionNames }),
      })).toThrow("SessionTransport: sessionRecords must share the same db handle");

      expect(() => checkedInventoryCaptureOptions(unknownSessionRecords, stubOf<ShadowCapture>({}), composedRig)).toThrow(
        "inventory capture: sessionRecords must share the rig repository database connection",
      );
      expect(() => checkedGenerationIdentity(refusingSeatInventory(), unknownSessionRegistry, mintNodeId("node-1"))).toThrow(
        "generation record: seatInventory must share the session registry database connection",
      );

      const setup = createTestApp(db, { tmux });
      expect(() => createApp({ ...setup.appDependencies, sessionRegistry: unknownSessionRegistry })).toThrow(
        "createApp: rigRepo and sessionRegistry must share the same db handle",
      );
      expect(() => createApp({ ...setup.appDependencies, discoveryRepo: unknownDiscoveryRepo })).toThrow(
        "createApp: discoveryRepo must share the same db handle",
      );
      const unknownReconciler = new SessionReconciler(stubOf<ConstructorParameters<typeof SessionReconciler>[0]>({
        storage: unknownReconcilerStorage,
        rigRepo: composedRig.repository,
        sessionNames: validSessionNames,
        sessionRecords,
        eventBus,
        seatWriter: validSeatWriter,
      }));
      expect(() => createApp({ ...setup.appDependencies, sessionReconciler: unknownReconciler })).toThrow(
        "createApp: sessionReconciler must share the same db handle",
      );
    } finally {
      db.close();
    }
  });

  it("threat-line fail-closed pin: P3b guards refuse unregistered/unknown instances with verbatim error text", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const unknownSnapshotRepo = stubOf<SnapshotRepository>({});
      const unknownCheckpointStore = stubOf<CheckpointStore>({});
      const unknownContinuityStates = stubOf<ContinuityStates>({});
      const unknownPodRepo = stubOf<PodRepository>({});
      const unknownCaptureStore = stubOf<SnapshotCaptureStore>({});
      const unknownTeardownStorage = stubOf<RigTeardownStorage>({});

      const validEventLog = new SqliteRigEventLog(db);
      const eventBus = new EventBus(validEventLog);
      const composedRig = composeRigRepository(db);
      const sessionRecords = new SqliteSessionRecords(db);
      const sessionRegistry = new SessionRegistry(sessionRecords);
      const validSessionNames = new SqliteSessionNameLookup(db);
      const validSeatWriter = new SqliteSeatWriter(db, sessionRegistry);
      const validSnapshotRepo = new SqliteSnapshotRepository(db);
      const validCheckpointStore = new SqliteCheckpointStore(db);
      const validContinuityStates = new SqliteContinuityStates(db);
      const validPodRepo = new SqlitePodRepository(db);
      const validRigRecords = new SqliteRigRecords(db, composedRig);
      const validOutboxPorts = testOutboxPorts(db);
      const tmux = new TmuxAdapter(() => Promise.resolve(""));

      const validCaptureDeps = {
        db,
        composedRigRepo: composedRig,
        sessionRegistry,
        sessionRecords,
        eventBus,
        snapshotRepo: validSnapshotRepo,
        checkpointStore: validCheckpointStore,
        continuityStates: validContinuityStates,
        podRepo: validPodRepo,
      };
      expect(() => new SqliteSnapshotCapture({ ...validCaptureDeps, snapshotRepo: unknownSnapshotRepo })).toThrow(
        "SnapshotCapture: snapshotRepo must share the same db handle",
      );
      expect(() => new SqliteSnapshotCapture({ ...validCaptureDeps, checkpointStore: unknownCheckpointStore })).toThrow(
        "SnapshotCapture: checkpointStore must share the same db handle",
      );
      expect(() => new SqliteSnapshotCapture({ ...validCaptureDeps, continuityStates: unknownContinuityStates })).toThrow(
        "SnapshotCapture: continuityStates must share the same db handle",
      );
      expect(() => new SqliteSnapshotCapture({ ...validCaptureDeps, podRepo: unknownPodRepo })).toThrow(
        "SnapshotCapture: podRepo must share the same db handle",
      );

      const unknownSnapshotCapture = new SnapshotCapture({
        store: unknownCaptureStore,
        rigRepo: composedRig.repository,
        sessionRegistry,
        sessionRecords,
        eventBus,
        snapshotRepo: validSnapshotRepo,
        checkpointStore: validCheckpointStore,
        continuityStates: validContinuityStates,
        podRepo: validPodRepo,
      });

      const validNodeLauncher = composeNodeLauncher(composedRig, stubOf<Parameters<typeof composeNodeLauncher>[1]>({
        db,
        sessionRegistry,
        sessionRecords,
        eventBus,
        seatWriter: validSeatWriter,
        host: fixedHostEnvironment(),
      }));
      const validRestoreDeps = stubOf<Parameters<typeof composeRestoreOrchestrator>[0]>({
        db,
        composedRigRepo: composedRig,
        seatEffortReads: new SqliteSeatReader(db),
        nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
        sessionRecords,
        seatWriter: validSeatWriter,
        eventBus,
        snapshotRepo: validSnapshotRepo,
        checkpointStore: validCheckpointStore,
        snapshotCapture: new SqliteSnapshotCapture(validCaptureDeps),
        nodeLauncher: validNodeLauncher,
        outboxPorts: validOutboxPorts,
        launchObservations: new SqliteAppliedLaunchObservations(db),
      });
      expect(() => composeRestoreOrchestrator({ ...validRestoreDeps, snapshotRepo: unknownSnapshotRepo })).toThrow(
        "RestoreOrchestrator: snapshotRepo must share the same db handle",
      );
      expect(() => composeRestoreOrchestrator({ ...validRestoreDeps, checkpointStore: unknownCheckpointStore })).toThrow(
        "RestoreOrchestrator: checkpointStore must share the same db handle",
      );
      expect(() => composeRestoreOrchestrator({ ...validRestoreDeps, snapshotCapture: unknownSnapshotCapture })).toThrow(
        "RestoreOrchestrator: snapshotCapture must share the same db handle",
      );

      expect(() => composeRigTeardownOrchestrator(composedRig, stubOf<Parameters<typeof composeRigTeardownOrchestrator>[1]>({
        db,
        sessionRecords,
        eventBus,
        snapshotCapture: unknownSnapshotCapture,
        rigRecords: validRigRecords,
      }))).toThrow("RigTeardownOrchestrator: snapshotCapture must share the same db handle");

      expect(() => composeRigSpecExporter(composedRig, { sessionRegistry, sessionRecords, podRepo: unknownPodRepo })).toThrow(
        "RigSpecExporter: podRepo must share the same db handle",
      );

      expect(() => composePodRigInstantiator(stubOf<Parameters<typeof composePodRigInstantiator>[0]>({
        db,
        composedRigRepo: composedRig,
        seatEffortReads: new SqliteSeatReader(db),
        projectionManifest: new SqliteProjectionManifest(db),
        sessionRegistry,
        eventBus,
        nodeLauncher: validNodeLauncher,
        inventory: inventoryOver(db),
        podRepo: unknownPodRepo,
      }))).toThrow("PodRigInstantiator: podRepo must share the same db handle");

      expect(() => new SqliteWhoamiRecords(db, { sessionNames: validSessionNames, podRepo: unknownPodRepo })).toThrow(
        "WhoamiService: podRepo must share the same db handle",
      );

      const setup = createTestApp(db, { tmux });
      expect(() => createApp({ ...setup.appDependencies, snapshotRepo: unknownSnapshotRepo })).toThrow(
        "createApp: snapshotRepo must share the same db handle",
      );
      expect(() => createApp({ ...setup.appDependencies, snapshotCapture: unknownSnapshotCapture })).toThrow(
        "createApp: snapshotCapture must share the same db handle",
      );
      const unknownTeardown = new RigTeardownOrchestrator(stubOf<ConstructorParameters<typeof RigTeardownOrchestrator>[0]>({
        storage: unknownTeardownStorage,
        rigRepo: composedRig.repository,
        sessionRecords,
        eventBus,
        rigRecords: validRigRecords,
        snapshotCapture: new SqliteSnapshotCapture(validCaptureDeps),
      }));
      expect(() => createApp({ ...setup.appDependencies, teardownOrchestrator: unknownTeardown })).toThrow(
        "createApp: teardownOrchestrator must share the same db handle",
      );
    } finally {
      db.close();
    }
  });

  it("threat-line fail-closed pin: P4a guards refuse unregistered/unknown instances with verbatim error text", async () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const unknownSeatInventoryFacts = stubOf<SeatInventoryFacts>({});
      const unknownSeatEffortReads = stubOf<Parameters<typeof composePodRigInstantiator>[0]["seatEffortReads"]>({});
      const unknownSeatWriter = stubOf<SeatWriter>({});
      const unknownInventory = stubOf<SeatInventory>({});
      const unknownServiceInventory = new SeatInventoryService({ attachCommand: seatAttachCommand, facts: unknownSeatInventoryFacts });
      const unknownPsFacts = stubOf<PsProjectionFacts>({});
      const unknownSeatReader = stubOf<SeatIdentityReader>({});
      const unknownPersonaLaunchWriter = stubOf<PersonaLaunchWriter>({});
      const unknownRotationStore = stubOf<SeatRotationStore>({});

      const validEventLog = new SqliteRigEventLog(db);
      const eventBus = new EventBus(validEventLog);
      const composedRig = composeRigRepository(db);
      const sessionRecords = new SqliteSessionRecords(db);
      const sessionRegistry = new SessionRegistry(sessionRecords);
      const validSessionNames = new SqliteSessionNameLookup(db);
      const validSeatWriter = new SqliteSeatWriter(db, sessionRegistry);
      const validOutboxPorts = testOutboxPorts(db);
      const queueRepo = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const validSpecs = new SqliteWorkflowSpecs(db);
      const validInstances = new SqliteWorkflowInstances(db);
      const validTrails = new SqliteWorkflowStepTrails(db);
      const validInventory = inventoryOver(db);
      const tmux = new TmuxAdapter(() => Promise.resolve(""));

      const baseNodeLauncherDeps = stubOf<Parameters<typeof composeNodeLauncher>[1]>({
        db,
        sessionRegistry,
        sessionRecords,
        eventBus,
        seatWriter: validSeatWriter,
        host: fixedHostEnvironment(),
      });
      expect(() => composeNodeLauncher(composedRig, { ...baseNodeLauncherDeps, personaLaunchWriter: unknownPersonaLaunchWriter })).toThrow(
        "NodeLauncher: personaLaunchWriter must share the same db handle",
      );
      expect(() => composeNodeLauncher(composedRig, { ...baseNodeLauncherDeps, seatWriter: unknownSeatWriter })).toThrow(
        "NodeLauncher: seatWriter must share the same db handle",
      );

      expect(() => composeStartupOrchestrator(composedRig, stubOf<Parameters<typeof composeStartupOrchestrator>[1]>({
        db,
        sessionRecords,
        eventBus,
        nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
        launchObservations: new SqliteAppliedLaunchObservations(db),
        personaLaunchWriter: unknownPersonaLaunchWriter,
      }))).toThrow("StartupOrchestrator: personaLaunchWriter must share the same db handle");

      const validCaptureDeps = {
        db,
        composedRigRepo: composedRig,
        sessionRegistry,
        sessionRecords,
        eventBus,
        snapshotRepo: new SqliteSnapshotRepository(db),
        checkpointStore: new SqliteCheckpointStore(db),
        continuityStates: new SqliteContinuityStates(db),
        podRepo: new SqlitePodRepository(db),
      };
      const validNodeLauncher = composeNodeLauncher(composedRig, baseNodeLauncherDeps);
      const validRestoreDeps = stubOf<Parameters<typeof composeRestoreOrchestrator>[0]>({
        db,
        composedRigRepo: composedRig,
        seatEffortReads: new SqliteSeatReader(db),
        nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
        sessionRecords,
        seatWriter: validSeatWriter,
        eventBus,
        snapshotRepo: validCaptureDeps.snapshotRepo,
        checkpointStore: validCaptureDeps.checkpointStore,
        snapshotCapture: new SqliteSnapshotCapture(validCaptureDeps),
        nodeLauncher: validNodeLauncher,
        outboxPorts: validOutboxPorts,
        launchObservations: new SqliteAppliedLaunchObservations(db),
      });
      expect(() => composeRestoreOrchestrator({ ...validRestoreDeps, seatEffortReads: unknownSeatEffortReads })).toThrow(
        "RestoreOrchestrator: seatEffortReads must share the same db handle",
      );
      expect(() => composeRestoreOrchestrator({ ...validRestoreDeps, personaLaunchWriter: unknownPersonaLaunchWriter })).toThrow(
        "RestoreOrchestrator: personaLaunchWriter must share the same db handle",
      );
      expect(() => composeRestoreOrchestrator({ ...validRestoreDeps, seatWriter: unknownSeatWriter })).toThrow(
        "RestoreOrchestrator: seatWriter must share the same db handle",
      );

      expect(() => checkedGenerationIdentity(unknownInventory, sessionRegistry, mintNodeId("node-1"))).toThrow(
        "generation record: seatInventory must share the session registry database connection",
      );
      expect(() => checkedGenerationIdentity(unknownServiceInventory, sessionRegistry, mintNodeId("node-1"))).toThrow(
        "generation record: seatInventory must share the session registry database connection",
      );

      type ProjParams = Parameters<typeof composeWorkflowProjector>;
      expect(() => composeWorkflowProjector(
        db, stubOf<ProjParams[1]>({}), validSessionNames, unknownInventory, eventBus, queueRepo,
        stubOf<ProjParams[6]>({}), stubOf<ProjParams[7]>({}), stubOf<ProjParams[8]>({}),
        clockFrom(() => new Date()), stubOf<ProjParams[10]>({}), new SqliteWatchdogJobs(db, systemClock),
      )).toThrow("WorkflowProjector: inventory must read the same database connection as db (role resolution reads assigned work inside the projector's transaction)");
      expect(() => composeWorkflowProjector(
        db, stubOf<ProjParams[1]>({}), validSessionNames, unknownServiceInventory, eventBus, queueRepo,
        stubOf<ProjParams[6]>({}), stubOf<ProjParams[7]>({}), stubOf<ProjParams[8]>({}),
        clockFrom(() => new Date()), stubOf<ProjParams[10]>({}), new SqliteWatchdogJobs(db, systemClock),
      )).toThrow("WorkflowProjector: inventory must read the same database connection as db (role resolution reads assigned work inside the projector's transaction)");

      const baseWorkflowDeps = {
        db,
        sessionNames: validSessionNames,
        inventory: validInventory,
        eventBus,
        queueRepo,
        workflowSpecs: validSpecs,
        workflowInstances: validInstances,
        workflowStepTrails: validTrails,
        credentialFiles: NO_CREDENTIAL_FILES,
        hostRegistryPath: testHostRegistryPath,
      };
      expect(() => composeWorkflowRuntime({ clock: clockFrom(() => new Date()), ...baseWorkflowDeps, inventory: unknownInventory })).toThrow(
        "WorkflowRuntime: inventory must read the same database connection as db (role resolution reads assigned work inside the runtime's transaction)",
      );
      expect(() => composeWorkflowRuntime({ clock: clockFrom(() => new Date()), ...baseWorkflowDeps, inventory: unknownServiceInventory })).toThrow(
        "WorkflowRuntime: inventory must read the same database connection as db (role resolution reads assigned work inside the runtime's transaction)",
      );

      expect(() => composeSessionReconciler(composedRig, stubOf<Parameters<typeof composeSessionReconciler>[1]>({
        storage: new SqliteSessionReconcilerStorage(db),
        sessionNames: validSessionNames,
        sessionRecords,
        eventBus,
        seatWriter: unknownSeatWriter,
      }))).toThrow("SessionReconciler: seatWriter must share the same db handle");

      expect(() => composeSessionTransport(composedRig, { clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock,
        seatHistory: testSeatHistory(db),
        seatInventoryFacts: unknownSeatInventoryFacts,
        seatWriter: validSeatWriter,
        host: fixedHostEnvironment(),
        tmuxAdapter: tmux,
        sessionRecords,
        outboxPorts: validOutboxPorts,
        sleep: async () => { await Promise.resolve(); },
      })).toThrow("SessionTransport: seatInventoryFacts must share the same db handle");

      expect(() => sqliteSeatLifecycleStore(db, {
        composedRigRepo: composedRig,
        sessionRecords,
        eventBus,
        seatWriter: unknownSeatWriter,
      })).toThrow("SeatLifecycleService: seatWriter must share the same db handle");

      const basePodDeps = stubOf<Parameters<typeof composePodRigInstantiator>[0]>({
        db,
        composedRigRepo: composedRig,
        seatEffortReads: new SqliteSeatReader(db),
        projectionManifest: new SqliteProjectionManifest(db),
        sessionRegistry,
        eventBus,
        nodeLauncher: validNodeLauncher,
        inventory: validInventory,
        podRepo: new SqlitePodRepository(db),
      });
      expect(() => composePodRigInstantiator({ ...basePodDeps, seatEffortReads: unknownSeatEffortReads })).toThrow(
        "PodRigInstantiator: seatEffortReads must share the same db handle",
      );
      expect(() => composePodRigInstantiator({ ...basePodDeps, inventory: unknownInventory })).toThrow(
        "PodRigInstantiator: inventory must read the same database connection as db (the running-session count runs inside the create transaction)",
      );
      expect(() => composePodRigInstantiator({ ...basePodDeps, inventory: unknownServiceInventory })).toThrow(
        "PodRigInstantiator: inventory must read the same database connection as db (the running-session count runs inside the create transaction)",
      );

      const setup = createTestApp(db, { tmux });
      const unknownPsService = new PsProjectionService({ now: () => Date.now(), facts: unknownPsFacts, inventory: validInventory });
      expect(() => createApp({ ...setup.appDependencies, psProjectionService: unknownPsService })).toThrow(
        "createApp: psProjectionService must share the same db handle",
      );

      // Last 2 guards moved from domain/seat-attention-reconciler.ts to adapters/sqlite-seat-attention-reconciler.ts:
      // both refuse unknown instances in every direction (valid vs unknown, unknown vs valid, unknown vs unknown).
      await expect(rebindAndVerifyPaneIdentityOverSqlite(stubOf<Parameters<typeof rebindAndVerifyPaneIdentityOverSqlite>[0]>({
        rotationStore: new SqliteSeatRotationStore(db),
        personaLaunch: { writer: unknownPersonaLaunchWriter, sessionId: "s" },
      }))).rejects.toThrow("PaneIdentity: personaLaunchWriter must share the same db handle");
      await expect(rebindAndVerifyPaneIdentityOverSqlite(stubOf<Parameters<typeof rebindAndVerifyPaneIdentityOverSqlite>[0]>({
        rotationStore: unknownRotationStore,
        personaLaunch: { writer: new SqlitePersonaLaunchWriter(db), sessionId: "s" },
      }))).rejects.toThrow("PaneIdentity: personaLaunchWriter must share the same db handle");
      await expect(rebindAndVerifyPaneIdentityOverSqlite(stubOf<Parameters<typeof rebindAndVerifyPaneIdentityOverSqlite>[0]>({
        rotationStore: unknownRotationStore,
        personaLaunch: { writer: unknownPersonaLaunchWriter, sessionId: "s" },
      }))).rejects.toThrow("PaneIdentity: personaLaunchWriter must share the same db handle");

      // Before-write pin (P4a F1): live tmux.listPanes spy + seeded rig/node + real SqliteSeatWriter on db A
      // + split SqlitePersonaLaunchWriter on db B (and unknown writer) must refuse BEFORE calling listPanes
      // or inserting into seat_identity_verdicts. Kills M4_REORDER_GUARD_AFTER_CALL.
      const splitPersonaDb = createDb();
      migrate(splitPersonaDb, ALL_MIGRATIONS);
      try {
        const seededRigId = mintRigId("rig-pane-guard");
        const seededLogicalId = mintLogicalId("worker.pane");
        const seededNodeId = mintNodeId("node-pane-guard");
        db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(seededRigId, "pane-guard");
        db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES (?, ?, ?)").run(
          seededNodeId,
          seededRigId,
          seededLogicalId,
        );
        const listPanes = vi.fn(() => Promise.resolve([]));
        const liveTmux = {
          listPanes,
          getPanePid: vi.fn(() => Promise.resolve(null)),
          getPaneCommand: vi.fn(() => Promise.resolve(null)),
        };
        const baseLivePaneInput = {
          rotationStore: new SqliteSeatRotationStore(db),
          sessionRecords,
          seatWriter: validSeatWriter,
          tmux: liveTmux,
          seat: seatId(seededRigId, seededLogicalId),
          nodeId: seededNodeId,
          sessionName: "worker-pane@pane-guard",
          runtime: "claude-code",
        };
        const verdictRowCount = (): number =>
          db.prepare<[], { count: number }>("SELECT COUNT(*) AS count FROM seat_identity_verdicts").get()?.count ?? 0;
        expect(verdictRowCount()).toBe(0);

        await expect(rebindAndVerifyPaneIdentityOverSqlite({
          ...baseLivePaneInput,
          personaLaunch: { writer: new SqlitePersonaLaunchWriter(splitPersonaDb), sessionId: "s" },
        })).rejects.toThrow("PaneIdentity: personaLaunchWriter must share the same db handle");
        expect(listPanes).not.toHaveBeenCalled();
        expect(verdictRowCount()).toBe(0);

        await expect(rebindAndVerifyPaneIdentityOverSqlite({
          ...baseLivePaneInput,
          personaLaunch: { writer: unknownPersonaLaunchWriter, sessionId: "s" },
        })).rejects.toThrow("PaneIdentity: personaLaunchWriter must share the same db handle");
        expect(listPanes).not.toHaveBeenCalled();
        expect(verdictRowCount()).toBe(0);
      } finally {
        splitPersonaDb.close();
      }

      expect(() => composeSeatAttentionReconciler(stubOf<Parameters<typeof composeSeatAttentionReconciler>[0]>({
        rotationStore: new SqliteSeatRotationStore(db),
        seatReader: unknownSeatReader,
      }))).toThrow("SeatAttentionReconciler: seat reader must share the same database connection");
      expect(() => composeSeatAttentionReconciler(stubOf<Parameters<typeof composeSeatAttentionReconciler>[0]>({
        rotationStore: unknownRotationStore,
        seatReader: new SqliteSeatReader(db),
      }))).toThrow("SeatAttentionReconciler: seat reader must share the same database connection");
      expect(() => composeSeatAttentionReconciler(stubOf<Parameters<typeof composeSeatAttentionReconciler>[0]>({
        rotationStore: unknownRotationStore,
        seatReader: unknownSeatReader,
      }))).toThrow("SeatAttentionReconciler: seat reader must share the same database connection");
    } finally {
      db.close();
    }
  });

  it("threat-line fail-closed pin: P4b guards refuse unregistered/unknown instances with verbatim error text", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const unknownPermissionRecords = stubOf<NativePermissionRecords>({});
      const unknownPermissions = new NativePermissionStore(unknownPermissionRecords);
      const unknownObservations = stubOf<AppliedLaunchObservations>({});
      const unknownManifest = stubOf<ProjectionManifest>({});
      const unknownPendingRenewals = stubOf<PendingRenewalStore>({});
      const unknownStartupContext = stubOf<StartupContextWriter>({});
      const unknownInvalidator = stubOf<OccupantInvalidator>({});

      const validEventLog = new SqliteRigEventLog(db);
      const eventBus = new EventBus(validEventLog);
      const composedRig = composeRigRepository(db);
      const sessionRecords = new SqliteSessionRecords(db);
      const sessionRegistry = new SessionRegistry(sessionRecords);
      const validSeatWriter = new SqliteSeatWriter(db, sessionRegistry);
      const validPermissions = new NativePermissionStore(new SqliteNativePermissionRecords(db));
      const validObservations = new SqliteAppliedLaunchObservations(db);
      const validOutboxPorts = testOutboxPorts(db);
      const validInventory = inventoryOver(db);
      const tmux = new TmuxAdapter(() => Promise.resolve(""));

      expect(() => composeSeatStatusService(composedRig, {
        inventory: validInventory,
        eventLog: validEventLog,
        nativePermissions: unknownPermissions,
        launchObservations: validObservations,
      })).toThrow("SeatStatusService: nativePermissions must share the same db handle");
      expect(() => composeSeatStatusService(composedRig, {
        inventory: validInventory,
        eventLog: validEventLog,
        nativePermissions: validPermissions,
        launchObservations: unknownObservations,
      })).toThrow("SeatStatusService: launchObservations must share the same db handle");

      expect(() => composeSeatSwitchClientService(composedRig, stubOf<Parameters<typeof composeSeatSwitchClientService>[1]>({
        inventory: validInventory,
        eventLog: validEventLog,
        nativePermissions: unknownPermissions,
        launchObservations: validObservations,
      }))).toThrow("SeatSwitchClientService: nativePermissions must share the same db handle");
      expect(() => composeSeatSwitchClientService(composedRig, stubOf<Parameters<typeof composeSeatSwitchClientService>[1]>({
        inventory: validInventory,
        eventLog: validEventLog,
        nativePermissions: validPermissions,
        launchObservations: unknownObservations,
      }))).toThrow("SeatSwitchClientService: launchObservations must share the same db handle");

      expect(() => composeSeatHandoverPlanner(composedRig, stubOf<Parameters<typeof composeSeatHandoverPlanner>[1]>({
        inventory: validInventory,
        eventLog: validEventLog,
        nativePermissions: unknownPermissions,
        launchObservations: validObservations,
      }))).toThrow("SeatHandoverPlanner: nativePermissions must share the same db handle");
      expect(() => composeSeatHandoverPlanner(composedRig, stubOf<Parameters<typeof composeSeatHandoverPlanner>[1]>({
        inventory: validInventory,
        eventLog: validEventLog,
        nativePermissions: validPermissions,
        launchObservations: unknownObservations,
      }))).toThrow("SeatHandoverPlanner: launchObservations must share the same db handle");

      expect(() => composeSeatHandoverService(composedRig, stubOf<Parameters<typeof composeSeatHandoverService>[1]>({
        inventory: validInventory,
        eventBus,
        nativePermissions: unknownPermissions,
        launchObservations: validObservations,
        seatHandoverPersistence: sqliteSeatHandoverPersistence(db),
      }))).toThrow("SeatHandoverService: nativePermissions must share the same db handle");
      expect(() => composeSeatHandoverService(composedRig, stubOf<Parameters<typeof composeSeatHandoverService>[1]>({
        inventory: validInventory,
        eventBus,
        nativePermissions: validPermissions,
        launchObservations: unknownObservations,
        seatHandoverPersistence: sqliteSeatHandoverPersistence(db),
      }))).toThrow("SeatHandoverService: launchObservations must share the same db handle");

      const baseStartupDeps = stubOf<Parameters<typeof composeStartupOrchestrator>[1]>({
        db,
        sessionRecords,
        eventBus,
        seatWriter: validSeatWriter,
        nativePermissions: validPermissions,
        launchObservations: validObservations,
      });
      expect(() => composeStartupOrchestrator(composedRig, { ...baseStartupDeps, nativePermissions: unknownPermissions })).toThrow(
        "StartupOrchestrator: nativePermissions must share the same db handle",
      );
      expect(() => composeStartupOrchestrator(composedRig, { ...baseStartupDeps, launchObservations: unknownObservations })).toThrow(
        "StartupOrchestrator: launchObservations must share the same db handle",
      );
      expect(() => composeStartupOrchestrator(composedRig, { ...baseStartupDeps, startupContext: unknownStartupContext })).toThrow(
        "StartupOrchestrator: launchObservations must share the same db handle",
      );

      const validCaptureDeps = {
        db,
        composedRigRepo: composedRig,
        sessionRegistry,
        sessionRecords,
        eventBus,
        snapshotRepo: new SqliteSnapshotRepository(db),
        checkpointStore: new SqliteCheckpointStore(db),
        continuityStates: new SqliteContinuityStates(db),
        podRepo: new SqlitePodRepository(db),
      };
      const validNodeLauncher = composeNodeLauncher(composedRig, stubOf<Parameters<typeof composeNodeLauncher>[1]>({
        db,
        sessionRegistry,
        sessionRecords,
        eventBus,
        seatWriter: validSeatWriter,
        host: fixedHostEnvironment(),
      }));
      const validRestoreDeps = stubOf<Parameters<typeof composeRestoreOrchestrator>[0]>({
        db,
        composedRigRepo: composedRig,
        seatEffortReads: new SqliteSeatReader(db),
        nativePermissions: validPermissions,
        sessionRecords,
        seatWriter: validSeatWriter,
        eventBus,
        snapshotRepo: validCaptureDeps.snapshotRepo,
        checkpointStore: validCaptureDeps.checkpointStore,
        snapshotCapture: new SqliteSnapshotCapture(validCaptureDeps),
        nodeLauncher: validNodeLauncher,
        outboxPorts: validOutboxPorts,
        launchObservations: validObservations,
      });
      expect(() => composeRestoreOrchestrator({ ...validRestoreDeps, nativePermissions: unknownPermissions })).toThrow(
        "RestoreOrchestrator: nativePermissions must share the same db handle",
      );
      expect(() => composeRestoreOrchestrator({ ...validRestoreDeps, launchObservations: unknownObservations })).toThrow(
        "RestoreOrchestrator: launchObservations must share the same db handle",
      );

      expect(() => composePodRigInstantiator(stubOf<Parameters<typeof composePodRigInstantiator>[0]>({
        db,
        composedRigRepo: composedRig,
        seatEffortReads: new SqliteSeatReader(db),
        projectionManifest: unknownManifest,
        sessionRegistry,
        eventBus,
        nodeLauncher: validNodeLauncher,
        inventory: validInventory,
        podRepo: new SqlitePodRepository(db),
      }))).toThrow("PodRigInstantiator: projectionManifest must share the same db handle");

      const handoverFactory = sqliteSeatHandoverPersistence(db);
      const validHandoverDeps = stubOf<Parameters<typeof handoverFactory>[0]>({
        sessionRegistry,
        sessionRecords,
        discoveryRepo: new SqliteDiscoveryRepository(db),
        eventBus,
        launchGenerations: new LaunchGenerations({ records: sessionRecords, ledger: new InMemoryLaunchLedger(), ids: { next: () => "g" } }),
      });
      expect(() => handoverFactory({ ...validHandoverDeps, occupantInvalidator: unknownInvalidator })).toThrow(
        "SeatHandoverService: occupantInvalidator must share the same db handle",
      );
      expect(() => handoverFactory({
        ...validHandoverDeps,
        occupantInvalidator: new DefaultOccupantInvalidator({
          enforcer: { invalidateOccupant() { return; } },
          contextUsage: { invalidateOccupantSidecar() { return; } },
          watchdog: { dropArmedByRegisteringGeneration: () => 0 },
        }),
      })).toThrow("SeatHandoverService: occupantInvalidator must share the same db handle");
      expect(() => handoverFactory({
        ...validHandoverDeps,
        occupantInvalidator: new DefaultOccupantInvalidator({
          enforcer: { invalidateOccupant() { return; } },
          contextUsage: { invalidateOccupantSidecar() { return; } },
          queue: { releaseClaimsByGeneration: () => 0 },
        }),
      })).toThrow("SeatHandoverService: occupantInvalidator must share the same db handle");

      const setup = createTestApp(db, { tmux });
      expect(() => createApp({ ...setup.appDependencies, pendingRenewals: unknownPendingRenewals })).toThrow(
        "createApp: pendingRenewals must share the same db handle",
      );
    } finally {
      db.close();
    }
  });

  it("threat-line fail-closed pin: P5 guards refuse unregistered/unknown instances with verbatim error text", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const unknownPackageRepo = stubOf<PackageRepository>({});
      const unknownInstallRepo = stubOf<InstallRepository>({});
      const unknownBootstrapRepo = new BootstrapRepository(stubOf<BootstrapRecords>({}));
      const unknownRuntimeVerifier = new RuntimeVerifier({ clock: systemClock, exec: () => Promise.resolve(""), verifications: stubOf<RuntimeVerifications>({}) });
      const unknownInstallExecutor = new ExternalInstallExecutor({ exec: () => Promise.resolve(""), journal: stubOf<ExternalInstallJournal>({}), monotonicClock: { nowMs: () => 0 } });

      const validPackageRepo = new SqlitePackageRepository(db);
      const validInstallRepo = new SqliteInstallRepository(db);
      const validBootstrapRepo = new BootstrapRepository(new SqliteBootstrapRecords(db));
      const validRuntimeVerifier = new RuntimeVerifier({ clock: systemClock, exec: () => Promise.resolve(""), verifications: new SqliteRuntimeVerifications(db) });
      const validInstallExecutor = new ExternalInstallExecutor({ exec: () => Promise.resolve(""), journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } });
      const validPackageInstallService = composePackageInstallService(stubOf<Parameters<typeof composePackageInstallService>[0]>({
        packageRepo: validPackageRepo,
        installRepo: validInstallRepo,
      }));
      const composedRig = composeRigRepository(db);
      const tmux = new TmuxAdapter(() => Promise.resolve(""));

      expect(() => composePackageInstallService(stubOf<Parameters<typeof composePackageInstallService>[0]>({
        packageRepo: unknownPackageRepo,
        installRepo: validInstallRepo,
      }))).toThrow("PackageInstallService: installRepo must share the same db handle");
      expect(() => composePackageInstallService(stubOf<Parameters<typeof composePackageInstallService>[0]>({
        packageRepo: validPackageRepo,
        installRepo: unknownInstallRepo,
      }))).toThrow("PackageInstallService: installRepo must share the same db handle");
      expect(() => composePackageInstallService(stubOf<Parameters<typeof composePackageInstallService>[0]>({
        packageRepo: unknownPackageRepo,
        installRepo: unknownInstallRepo,
      }))).toThrow("PackageInstallService: installRepo must share the same db handle");

      const baseBootstrapDeps = stubOf<Parameters<typeof composeBootstrapOrchestrator>[0]>({
        db,
        composedRigRepo: composedRig,
        bootstrapRepo: validBootstrapRepo,
        runtimeVerifier: validRuntimeVerifier,
        installExecutor: validInstallExecutor,
        packageInstallService: validPackageInstallService,
      });
      expect(() => composeBootstrapOrchestrator({ ...baseBootstrapDeps, bootstrapRepo: unknownBootstrapRepo })).toThrow(
        "BootstrapOrchestrator: bootstrapRepo must share the same db handle",
      );
      expect(() => composeBootstrapOrchestrator({ ...baseBootstrapDeps, runtimeVerifier: unknownRuntimeVerifier })).toThrow(
        "BootstrapOrchestrator: runtimeVerifier must share the same db handle",
      );
      expect(() => composeBootstrapOrchestrator({ ...baseBootstrapDeps, installExecutor: unknownInstallExecutor })).toThrow(
        "BootstrapOrchestrator: installExecutor must share the same db handle",
      );

      const setup = createTestApp(db, { tmux });
      expect(() => createApp({ ...setup.appDependencies, packageRepo: unknownPackageRepo })).toThrow(
        "createApp: packageRepo must share the same db handle",
      );
      expect(() => createApp({ ...setup.appDependencies, installRepo: unknownInstallRepo })).toThrow(
        "createApp: installRepo must share the same db handle",
      );
      expect(() => createApp({ ...setup.appDependencies, bootstrapRepo: unknownBootstrapRepo })).toThrow(
        "createApp: bootstrapRepo must share the same db handle",
      );
    } finally {
      db.close();
    }
  });
});
