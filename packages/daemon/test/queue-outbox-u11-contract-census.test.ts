import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
import { readdirSync, readFileSync } from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import type { QueueItems, FullQueueListRecord } from "../src/domain/queue-items.js";
import type { QueueEventJournal, QueuePorts, QueueUnitOfWork } from "../src/domain/queue-ports.js";
import { QueueRepository, QueueRepositoryError } from "../src/domain/queue-repository.js";
import type { QueueTransition, QueueTransitions } from "../src/domain/queue-transition-log.js";
import type { QueueWakes } from "../src/domain/queue/queue-wake-repository.js";
import type { WaitingRecoveryOwner } from "../src/domain/queue/queue-waiting.js";
import type { SessionNameLookup } from "../src/domain/session-name-lookup.js";
import type { SeatAttachmentQuery } from "../src/domain/seat/seat-reader.js";
import type { WatchdogJobs } from "../src/domain/watchdog-jobs.js";
import type { OutboxCustody } from "../src/domain/outbox-handler.js";
import type { SeatDirectory } from "../src/domain/seat-messaging/pump-ports.js";
import type { PersistedEvent, RigEvent } from "../src/domain/rig-event-types.js";
import { instantOf, storedTimeOf } from "../src/domain/time-values.js";
import { SqliteAttentionBoard } from "../src/adapters/sqlite-attention-board.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { assertSqliteOutboxPortsShare } from "../src/adapters/sqlite-outbox-ports.js";
import {
  composeQueueRepository,
  composeQueueRepositoryFromPorts,
  sqliteQueuePorts,
} from "../src/adapters/sqlite-queue-ports.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { createApp } from "../src/server.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { createTestApp } from "./helpers/test-app.js";
import { must } from "./helpers/must.js";

const HERE = nodePath.dirname(fileURLToPath(import.meta.url));
const SRC = nodePath.resolve(HERE, "../src");
const REPO_ROOT = nodePath.resolve(HERE, "../../..");
const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]);
const SKIP_DIRS = new Set(["dist", "node_modules", ".git", ".rig-worktrees", ".workspaces"]);

const databases: ReturnType<typeof createDb>[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function openDb() {
  const db = createDb();
  databases.push(db);
  migrate(db, ALL_MIGRATIONS);
  return db;
}

const BANNED_DOMAIN_IDENTIFIERS = new Set([
  "EventBus",
  "persistWithinTransaction",
  "withNotifyEnvelope",
  "registerPersistedWithinActiveEnvelope",
  "assertQueuePortsShare",
  "assertOutboxPortsShare",
  "sharesConnectionWith",
  "isConnectionSharedBy",
  "servesRepository",
  "runInTransaction",
]);

const BANNED_DOMAIN_IDENTIFIER_LIST = [...BANNED_DOMAIN_IDENTIFIERS];

function scanBannedDomainSymbols(filePath: string, text: string): string[] {
  // Lossless AST prefilter (workspaces-9bd48): an identifier matching BANNED_DOMAIN_IDENTIFIERS or a `db: object`
  // parameter must contain one of the literal stems or a \u identifier escape.
  if (!BANNED_DOMAIN_IDENTIFIER_LIST.some((name) => text.includes(name)) && !text.includes("db") && !text.includes("\\u")) {
    return [];
  }
  const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, false);
  const hits: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && BANNED_DOMAIN_IDENTIFIERS.has(node.text)) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      hits.push(`${filePath}:${String(line + 1)} identifier ${node.text}`);
    }
    if (
      ts.isParameter(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "db" &&
      node.type?.kind === ts.SyntaxKind.ObjectKeyword
    ) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      hits.push(`${filePath}:${String(line + 1)} parameter db: object`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
}

function scanNewQueueRepositoryCalls(filePath: string, text: string): string[] {
  if (!text.includes("QueueRepository") && !text.includes("\\u")) return [];
  const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, false);
  const hits: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "QueueRepository") {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      hits.push(`${filePath}:${String(line + 1)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
}

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = nodePath.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
  }
  return out.sort();
}

function listCodeFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      out.push(...listCodeFiles(nodePath.join(dir, entry.name)));
    } else if (entry.isFile() && CODE_EXTENSIONS.has(nodePath.extname(entry.name))) {
      out.push(nodePath.join(dir, entry.name));
    }
  }
  return out.sort();
}

function unexpected(method: string): never {
  throw new Error(`unexpected in-memory port call: ${method}`);
}

function makeInMemoryQueueRig() {
  const records: Map<string, FullQueueListRecord> = new Map();
  const transitions: QueueTransition[] = [];
  let nextTransitionId = 1;
  let nextSeq = 1;
  let executeCalls = 0;
  let savepointCalls = 0;
  let savepointRollbacks = 0;
  let envelopeCalls = 0;
  const recordedEvents: PersistedEvent[] = [];
  const publishedEvents: PersistedEvent[] = [];
  const listeners: Set<(event: PersistedEvent) => void> = new Set();

  const toPersisted = (event: RigEvent): PersistedEvent => ({
    ...event,
    seq: nextSeq++,
    createdAt: "2026-12-07T09:00:00.000Z",
  });

  const journal: QueueEventJournal = {
    recordInTransaction(event) {
      const persisted = toPersisted(event);
      recordedEvents.push(persisted);
      return persisted;
    },
    recordAutoRegisteredInTransaction(event) {
      const persisted = toPersisted(event);
      recordedEvents.push(persisted);
      return persisted;
    },
    runWithEventEnvelope(work) {
      envelopeCalls += 1;
      const inEnvelope: PersistedEvent[] = [];
      const result = work((event) => {
        const persisted = toPersisted(event);
        recordedEvents.push(persisted);
        inEnvelope.push(persisted);
        return persisted;
      });
      for (const persisted of inEnvelope) {
        publishedEvents.push(persisted);
        for (const listener of listeners) listener(persisted);
      }
      return result;
    },
    publishCommitted(event) {
      publishedEvents.push(event);
      for (const listener of listeners) listener(event);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  const unitOfWork: QueueUnitOfWork = {
    execute(work) {
      executeCalls += 1;
      return work();
    },
    executeSavepoint(work) {
      savepointCalls += 1;
      try {
        return work();
      } catch (err) {
        savepointRollbacks += 1;
        throw err;
      }
    },
  };

  const items: QueueItems = {
    createdItems: () => Array.from(records.values()),
    itemById: (id) => records.get(id),
    deliveredHumanUpdateReceipts: () => [],
    offers: () => true,
    overdueCandidates: () => [],
    undeliveredCandidates: () => [],
    insertCreatedItem(item) {
      const storedAt = storedTimeOf(item.at);
      records.set(item.id, {
        projection: "full",
        qitemId: item.id,
        createdAt: storedAt,
        updatedAt: storedAt,
        sourceSession: item.source,
        destinationSession: item.destination,
        state: "pending",
        priority: item.priority,
        tier: item.tier,
        tags: item.tags,
        blockedOn: null,
        handedOffTo: null,
        handedOffFrom: item.handedOffFrom,
        expiresAt: item.expiresAt ? storedTimeOf(item.expiresAt) : null,
        summary: null,
        humanIntent: null,
        closureReason: null,
        closureTarget: null,
        closureRequiredAt: null,
        claimedAt: null,
        lastNudgeAttempt: null,
        lastNudgeResult: null,
        lastNudgeFailureClass: null,
        lastHeartbeat: null,
        resolution: null,
        targetRepo: item.targetRepo,
        body: item.body,
        evidenceRef: null,
        humanDetail: null,
        chainOfRecord: item.chain,
        replyTo: null,
        humanQuestions: null,
        humanAnswers: null,
      });
    },
    insertHandoffSuccessor: (s) => {
      const storedAt = storedTimeOf(s.at);
      records.set(s.id, {
        projection: "full",
        qitemId: s.id,
        createdAt: storedAt,
        updatedAt: storedAt,
        sourceSession: s.source,
        destinationSession: s.destination,
        state: "pending",
        priority: s.priority,
        tier: s.tier,
        tags: s.tags,
        blockedOn: null,
        handedOffTo: null,
        handedOffFrom: s.handedOffFrom,
        expiresAt: null,
        summary: null,
        humanIntent: null,
        closureReason: null,
        closureTarget: null,
        closureRequiredAt: null,
        claimedAt: null,
        lastNudgeAttempt: null,
        lastNudgeResult: null,
        lastNudgeFailureClass: null,
        lastHeartbeat: null,
        resolution: null,
        targetRepo: s.targetRepo,
        body: s.body,
        evidenceRef: null,
        humanDetail: null,
        chainOfRecord: s.chain,
        replyTo: null,
        humanQuestions: null,
        humanAnswers: null,
      });
    },
    hasHandoffAdvisorySuccessor: () => false,
    reviewQueuePresent: () => false,
    reviewHolderCandidates: () => [],
    reviewRecentHolderCandidates: () => [],
    reviewSliceTagCandidates: () => [],
    claimsOfGeneration: () => [],
    blockedWaitersOf: () => [],
    handoffSuccessorIdsOf: () => [],
    retargetBlocker: () => unexpected("retargetBlocker"),
    resumeBlockedItem: () => unexpected("resumeBlockedItem"),
    clearActiveClosure(id) {
      const row = records.get(id);
      if (row) records.set(id, { ...row, closureReason: null, closureTarget: null });
    },
    recordNudgeAttempt(id, attemptedAt, result, failureClass) {
      const row = records.get(id);
      if (row) records.set(id, { ...row, lastNudgeAttempt: storedTimeOf(attemptedAt), lastNudgeResult: result, lastNudgeFailureClass: failureClass });
    },
    recordHandoff(id, state, updatedAt, destination, closureTarget) {
      const row = records.get(id);
      if (row) {
        records.set(id, {
          ...row,
          state,
          updatedAt: storedTimeOf(updatedAt),
          handedOffTo: destination,
          closureReason: "handed_off_to",
          closureTarget,
        });
      }
    },
    recordFallbackRoute: () => unexpected("recordFallbackRoute"),
    recordClaim: () => unexpected("recordClaim"),
    recordUnclaim: () => unexpected("recordUnclaim"),
    releaseGenerationClaim: () => unexpected("releaseGenerationClaim"),
    updateStateAndClosure(id, change) {
      const row = records.get(id);
      if (row) {
        records.set(id, {
          ...row,
          state: change.state,
          updatedAt: storedTimeOf(change.updatedAt),
          closureReason: change.closureReason,
          closureTarget: change.closureTarget,
          handedOffTo: change.handedOffTo,
          blockedOn: change.blockedOn,
        });
      }
    },
    wakeItemStateOf: (id) => records.get(id)?.state,
    pumpedWakeCandidateIds: () => [],
    keepaliveFrontierOf: () => [],
    historicalStuckExceptionOf: () => null,
    setHumanAnswers: () => undefined,
    setHumanIntent: () => undefined,
    setReplyTo: () => undefined,
    setHumanQuestions: () => undefined,
    setSummary(id, summary) {
      const row = records.get(id);
      if (row) records.set(id, { ...row, summary });
    },
    setEvidenceRef(id, evidenceRef) {
      const row = records.get(id);
      if (row) records.set(id, { ...row, evidenceRef });
    },
    setMintingGeneration: () => undefined,
    updateDestinationTarget: () => undefined,
    countDestinationState: () => 0,
    recentActiveIdsForDestination: () => [],
    withReadSnapshot: (read) => read(),
    countDestinationStates: () => 0,
    inProgressForDestination: () => [],
    countSource: () => 0,
    reviewAttentionCandidates: () => [],
    reviewOverdueCandidates: () => [],
    workflowExceptionObligationCandidates: () => [],
    workflowStuckExceptionCandidates: () => [],
    workflowFailureExceptionIds: () => [],
    fleetRigQueueRows: () => [],
    idleGateCandidates: () => [],
    idleGateItemFacts: () => null,
    reviewFrontierPacketOf: () => null,
    reviewWorkflowExceptionCandidates: () => [],
    activeIdsForDestinations: () => [],
    sliceMemberCreatedTimes: () => [],
    sliceMemberLatestUpdate: () => null,
    sliceMembershipShape: () => ({ tablePresent: false, tagsPresent: false }),
    sliceTaggedMembership: () => [],
    sliceFallbackMembership: () => [],
    pickupQueueItemsForView: () => [],
    podLoadForView: () => [],
    recentQueueItemsForView: () => [],
    founderQueueItemsForView: () => [],
    escalationQueueItemsForView: () => [],
    heldQueueItemsForView: () => [],
    executionMissionRows: () => [],
    executionMissionCandidateIds: () => [],
    lifecyclePacketOf: () => null,
    lifecycleBlockerOf: () => null,
    executionWaveMaps: () => [],
    executionActiveMissionRows: () => [],
    hasSweepSeatSuccessor: () => false,
    unreadableSweepSeatSuccessors: () => [],
    sweepFindingByDedupTag: () => null,
    openSweepFindings: () => ({ rows: [], next: null }),
    overdueSweepCandidates: () => ({ rows: [], next: null }),
    claimedSweepCandidates: () => ({ rows: [], next: null }),
    undeliveredSweepCandidates: () => ({ rows: [], next: null }),
    unclaimedSweepCandidates: () => ({ rows: [], next: null }),
    openDanglingSweepTagTexts: () => ({ rows: [], next: null }),
    custodySweepCandidates: () => ({ rows: [], next: null }),
    isSweepCandidate: () => false,
    damagedTaggedItems: () => [],
    replaceWakeAggregateTags: () => undefined,
    promptRefusalCandidates: () => [],
    hasClosedPromptDisposition: () => false,
    openPromptAggregateIds: () => [],
    usageLimitBlockerId: () => null,
    openWakeEscalationAggregates: () => [],
    openWakeEscalationCount: () => 0,
    openWakeEscalationId: () => null,
    isRetiredPromptRecovery: () => false,
    recoveryDispositionOf: () => null,
    wakeBackstopItemOf: () => null,
    pendingHandedOffWakeCandidates: () => [],
    recoveryCandidatesOf: () => [],
    failedWakeAttemptOf: () => null,
    parkedOwnerWakeFailureCandidates: () => [],
    postureContextOf: () => null,
    storySnapshotsOf: () => [],
    sessionPairsOf: () => [],
    messageOf: () => null,
    activeIdsNewestFirst: () => [],
    currentInProgressForSessions: () => [],
    assertStoreQueryable: () => undefined,
    openDependentsOf: () => [],
    waitingItemOf: () => null,
    nodeHandoverAt: () => null,
    openObligationsOf: () => [],
    destinationTargetsByIds: () => new Map(),
  };

  const transitionLog: QueueTransitions = {
    archiveSelected: () => 0,
    archivePresent: () => false,
    offers: () => true,
    retentionCandidates: () => [],
    retentionTransitionCount: () => transitions.length,
    closureOverdueTimesOf: () => [],
    latestPendingEntryOf: () => undefined,
    hasReplyThreadChoice: () => false,
    hasFallbackRoutedAfter: () => false,
    ownerNotificationNotesOf: () => [],
    idleGateSubstantiveMarker: () => 0,
    reviewSettledCandidates: () => [],
    custodyVerificationNotesOf: () => [],
    sweepLadderNotesOf: () => [],
    sweepLastTransitionOf: () => null,
    transitionTimesForDestination: () => [],
    hasParkedOwnerWakeFailure: () => false,
    pickupNotesOf: () => [],
    ladderHistoryAfter: () => [],
    activityForView: () => [],
    append(input) {
      const now = instantOf(new Date());
      const entry: QueueTransition = {
        transitionId: nextTransitionId++,
        qitemId: input.qitemId,
        ts: now,
        tsText: now,
        state: input.state,
        actorSession: input.actorSession,
        transitionNote: input.transitionNote ?? null,
        closureReason: input.closureReason ?? null,
        closureTarget: input.closureTarget ?? null,
        identityProvenance: input.identityProvenance ?? null,
        ownerNotificationKind: input.ownerNotificationKind ?? null,
        ownerNotificationLevel: input.ownerNotificationLevel ?? "RECORD",
      };
      transitions.push(entry);
      return entry;
    },
    listForQitem: (qitemId) => transitions.filter((t) => t.qitemId === qitemId),
    currentParkContinuation: () => null,
    listForQitemWindow: () => [],
    listForHandoffWindow: () => [],
    listForActor: () => [],
    listRecent: () => [],
    lastTransitionOf: () => null,
    touchedQitemsInWindow: () => [],
    lastMeaningfulOf: () => null,
    isClaimTransition: () => false,
    lastReturnToPendingOf: () => null,
    motionAfterClaim: () => 0,
    listForStory: () => [],
    firstTransitionOf: () => null,
    latestOwnerNotificationForQitem: () => null,
    hasOwnerNotificationReceipt: () => false,
    hasLegacyClosureOverdue: () => false,
  };

  const wakes: QueueWakes = {
    newestArmedQitemForRef: () => null,
    record: () => undefined,
    getForTransition: () => null,
    getStatus: () => null,
    waitReminderDisposition: () => "ended",
    armedWakeOf: () => null,
    armedWakeRefsOf: () => [],
    findBlockedQitemsByWatchdog: () => [],
    findQitemsByGeneratedTimer: () => [],
    findLiveQitemsByAttachedWatchdog: () => [],
    findCurrentQitemsByGeneratedTimer: () => [],
    currentParkTimerIds: () => [],
  };

  const watchdogJobs: WatchdogJobs = {
    register: () => unexpected("watchdog.register"),
    ensureAutoRegistration: () => unexpected("watchdog.ensureAutoRegistration"),
    findAutoRegistration: () => null,
    listExactTuple: () => [],
    getById: () => null,
    getByIdOrThrow: () => unexpected("watchdog.getByIdOrThrow"),
    listAll: () => [],
    listActive: () => [],
    recordEvaluation: () => undefined,
    recordDeliveryRetry: () => undefined,
    clearDeliveryRetry: () => undefined,
    updateSchedule: () => undefined,
    setActionable: () => undefined,
    recordWatchedFileBinding: () => undefined,
    recordThresholdFire: () => undefined,
    recordConditionReceipt: () => undefined,
    clearConditionReceipt: () => undefined,
    markTerminal: () => undefined,
    stop: () => unexpected("watchdog.stop"),
    dropArmedByRegisteringGeneration: () => 0,
    scheduleOf: () => null,
    registeredAtOf: () => null,
    conditionReceiptOf: () => null,
    hasConditionReceipts: () => false,
    activePeriodicReminders: () => ({ rows: [], next: null }),
  };

  const sessionNames: SessionNameLookup = {
    matches: () => [],
    wakeSessionsBySeat: () => [],
    latest: () => null,
    newestRunningSeat: () => null,
    absenceTarget: () => undefined,
    deliveryMeta: () => undefined,
    runningSeatOnNode: () => null,
    bindingNode: () => null,
    running: () => false,
    runningSeat: () => null,
    composedSeats: () => [],
    isNodeArchived: () => false,
    rigFacts: () => [],
  };

  const seats: SeatAttachmentQuery = {
    attachmentAnswering: () => ({ kind: "answered", paneBound: true }),
  };

  const recoveryOwner: WaitingRecoveryOwner = {
    resolve: () => null,
  };

  const ports: QueuePorts = {
    sessionNames,
    items,
    transitions: transitionLog,
    wakes,
    seats,
    watchdogJobs,
    recoveryOwner,
    unitOfWork,
  };

  const throwingOutbox: OutboxCustody = {
    openWakeIdsForTarget: () => [],
    atomically: (work) => work(),
    messageLedger: () => unexpected("outbox.messageLedger"),
    record: () => {
      throw new Error("simulated-outbox-stage-failure");
    },
    claimDelivery: () => null,
    releaseDelivery: () => undefined,
    reconcileAbandonedDirect: () => 0,
    countAttempt: () => undefined,
    closeMessageState: () => undefined,
    returnToPending: () => undefined,
    retain: () => unexpected("outbox.retain"),
    assertRetentionCapacity: () => undefined,
    retire: () => unexpected("outbox.retire"),
    heldForNode: () => ({ items: [], total: 0, limit: 10, offset: 0, truncated: false, unreadableHeld: [] }),
    markDelivered: () => unexpected("outbox.markDelivered"),
    claimNativeGroup: () => [],
    releaseNativeClaims: () => undefined,
    completeNativeWrites: () => undefined,
    isNativePending: () => false,
    ackNative: () => "no_match",
    settleNative: () => false,
    settleFallback: () => false,
    listNativePending: () => [],
    inStagingOrder: (entries) => entries,
    listHcUnsettled: () => [],
    listHcSweepable: () => [],
    retireHcUnsettled: () => unexpected("outbox.retireHcUnsettled"),
    settleHcUnsettled: () => false,
    markHcSendGone: () => false,
    labelOutcome: () => undefined,
    markFailed: () => unexpected("outbox.markFailed"),
    markIndeterminate: () => unexpected("outbox.markIndeterminate"),
    claimForDelivery: () => false,
    finalizeDelivery: () => unexpected("outbox.finalizeDelivery"),
    finalizeClaimed: () => unexpected("outbox.finalizeClaimed"),
    getById: () => null,
    lastTypedOutcome: () => null,
    listForSender: () => [],
    listPending: () => [],
    reconcileAbandonedSending: () => 0,
    pumpedNudgesFor: () => [],
    isCarriedByPump: () => false,
    pendingWakePeers: () => ({ carrying: [], unreadableTags: [] }),
    abandonedWakeClaims: () => [],
    bindGuardIfUnbound: () => undefined,
    failSupersededWake: () => false,
    hasNewerOpenWatchdogWake: () => false,
  };

  const seatDirectory: SeatDirectory = {
    fate: () => ({ kind: "live", occupantGeneration: null }),
  };

  return {
    journal,
    ports,
    throwingOutbox,
    seatDirectory,
    recordedEvents,
    publishedEvents,
    counts: () => ({ executeCalls, savepointCalls, savepointRollbacks, envelopeCalls }),
  };
}

describe("workspaces-pocg.9 U11 Slice 2 contract (Queue/Outbox seam-first)", () => {
  it("AST census: Queue/Outbox domain modules hold zero connection guards, zero db: object helpers, zero runInTransaction, and zero EventBus.persistWithinTransaction calls", () => {
    const targets = [
      "domain/queue-repository.ts",
      "domain/queue-ports.ts",
      "domain/outbox-ports.ts",
      "domain/attention-board.ts",
    ];
    const violations = targets.flatMap((rel) =>
      scanBannedDomainSymbols(rel, readFileSync(nodePath.join(SRC, rel), "utf8")),
    );
    expect(violations).toEqual([]);

    // Positive controls: verify the scanner catches every banned symbol and db: object.
    const synthetic = [
      'import type { EventBus } from "./event-bus.js";',
      "export function bad(db: object, bus: EventBus) {",
      "  assertQueuePortsShare(); assertOutboxPortsShare(db);",
      "  bus.persistWithinTransaction(); bus.withNotifyEnvelope(); bus.registerPersistedWithinActiveEnvelope();",
      "  return { sharesConnectionWith() {}, isConnectionSharedBy() {}, servesRepository() {}, runInTransaction() {} };",
      "}",
    ].join("\n");
    const caught = scanBannedDomainSymbols("synthetic.ts", synthetic);
    for (const symbol of BANNED_DOMAIN_IDENTIFIERS) {
      expect(caught.some((line) => line.endsWith(`identifier ${symbol}`)), `control for ${symbol}`).toBe(true);
    }
    expect(caught.some((line) => line.endsWith("parameter db: object")), "control for db: object").toBe(true);
  });

  it("AST census: zero direct new QueueRepository(...) in packages/daemon/src/ outside adapters/sqlite-queue-ports.ts", () => {
    const allowed = nodePath.join(SRC, "adapters/sqlite-queue-ports.ts");
    const hits = listTsFiles(SRC)
      .filter((abs) => abs !== allowed)
      .flatMap((abs) => scanNewQueueRepositoryCalls(nodePath.relative(SRC, abs), readFileSync(abs, "utf8")));
    expect(hits).toEqual([]);

    // Positive control: synthetic new QueueRepository is caught.
    expect(scanNewQueueRepositoryCalls("synthetic.ts", "const q = new QueueRepository(a, b);")).toEqual(["synthetic.ts:1"]);
  });

  it("AST census: zero direct new QueueRepository(...) across packages/ and scripts/ (.ts/.mjs/.js/.cjs) outside composition root and pure in-memory contract test", () => {
    const allowed = new Set([
      nodePath.join(SRC, "adapters/sqlite-queue-ports.ts"),
      nodePath.join(HERE, "queue-outbox-u11-contract-census.test.ts"),
    ]);
    const files = [
      ...listCodeFiles(nodePath.join(REPO_ROOT, "packages")),
      ...listCodeFiles(nodePath.join(REPO_ROOT, "scripts")),
    ];
    expect(files.length).toBeGreaterThan(500); // positive control: census walked the full tree
    const hits = files
      .filter((abs) => !allowed.has(abs))
      .flatMap((abs) => scanNewQueueRepositoryCalls(nodePath.relative(REPO_ROOT, abs), readFileSync(abs, "utf8")));
    expect(hits).toEqual([]);

    // Positive control: synthetic .mjs fixture calling new QueueRepository is caught.
    expect(
      scanNewQueueRepositoryCalls(
        "synthetic-fixture.mjs",
        "const repo = new QueueRepository(new EventBus(new SqliteRigEventLog(db)), sqliteQueuePorts(db));",
      ),
    ).toEqual(["synthetic-fixture.mjs:1"]);
  });

  it("records a nudge attempt at the injected time", () => {
    const rig = makeInMemoryQueueRig();
    const record = vi.spyOn(rig.ports.items, "recordNudgeAttempt");
    const repo = new QueueRepository(rig.journal, rig.ports, { clock: queueClock(() => Date.parse("2001-02-03T00:00:00.000Z")), monotonicClock: nodeMonotonicClock });
    repo.recordNudgeAttempt(mintQitemId("qitem-one"), "verified");
    expect(record.mock.calls[0]?.[1]).toBe("2001-02-03T00:00:00.000Z");
  });

  it("Pure in-memory QueueRepository runs create, update, recordForeignWakeReturn, and create savepoint isolation without SQLite or EventBus", async () => {
    expect("sharesConnectionWith" in QueueRepository.prototype).toBe(false);
    expect("isConnectionSharedBy" in QueueRepository.prototype).toBe(false);

    const rig = makeInMemoryQueueRig();
    const repo = new QueueRepository(rig.journal, rig.ports, { validateRig: () => true, clock: queueClock(() => Date.now()), monotonicClock: nodeMonotonicClock });
    repo.attachOutbox(rig.throwingOutbox, rig.seatDirectory);

    // Best-effort stageWakeIntent failure rolls back only the savepoint; create() still succeeds.
    const created = await repo.create({
      sourceSession: "exec-cos@u11",
      destinationSession: "build-impl2@u11",
      body: "pure in-memory task",
      nudge: true,
    });
    expect(created.state).toBe("pending");
    expect(repo.getById(created.qitemId)?.body).toBe("pure in-memory task");
    expect(rig.counts().executeCalls).toBe(1);
    expect(rig.counts().savepointCalls).toBe(1);
    expect(rig.counts().savepointRollbacks).toBe(1);
    expect(rig.publishedEvents.map((e) => e.type)).toEqual(["queue.created"]);

    // Update runs through QueueUnitOfWork and QueueEventJournal.
    const updated = repo.update({
      qitemId: created.qitemId,
      actorSession: "build-impl2@u11",
      state: "in-progress",
      transitionNote: "working in memory",
    });
    expect(updated.state).toBe("in-progress");
    expect(rig.publishedEvents.map((e) => e.type)).toEqual(["queue.created", "queue.updated"]);

    // recordForeignWakeReturn executes through QueueEventJournal.runWithEventEnvelope.
    repo.recordForeignWakeReturn(created.qitemId, "wake-u11", "target-replaced");
    expect(rig.counts().envelopeCalls).toBe(1);
    expect(rig.publishedEvents.map((e) => e.type)).toEqual(["queue.created", "queue.updated", "queue.updated"]);
  });

  it("Adapter composition guards preserve all verbatim refusal messages, exact error order, committed-before-heard & rollback invariants, savepoint rollback, event order, and legacy closure unreachability", async () => {
    const db = openDb();
    const other = openDb();
    const bus = new EventBus(new SqliteRigEventLog(db));

    // 1. All 7 QueuePorts connection guards preserve verbatim text AND exact refusal order.
    const orderedMembers = [
      ["sessionNames", "QueueRepository: queuePorts.sessionNames must share the repository's database connection"],
      ["recoveryOwner", "QueueRepository: queuePorts.recoveryOwner must share the repository's database connection"],
      ["watchdogJobs", "QueueRepository: watchdog jobs must use the same database connection as db"],
      ["transitions", "QueueRepository: queuePorts.transitions must share the repository's database connection"],
      ["items", "QueueRepository: queuePorts.items must share the repository's database connection"],
      ["wakes", "QueueRepository: queuePorts.wakes must share the repository's database connection"],
      ["telemetry", "QueueRepository: queuePorts.telemetry must share the repository's database connection"],
    ] as const;
    for (let i = 0; i < orderedMembers.length; i += 1) {
      const [member, expectedText] = must(orderedMembers[i]);
      const ownPorts = sqliteQueuePorts(db);
      const foreignPorts = sqliteQueuePorts(other);
      expect(
        () => composeQueueRepositoryFromPorts(db, bus, { ...ownPorts, [member]: foreignPorts[member] }, { clock: systemClock, monotonicClock: nodeMonotonicClock }),
        `single foreign member ${member}`,
      ).toThrow(expectedText);

      // Pairwise error-order pin: when member i AND member i+1 are both foreign, member i refuses first.
      const next = orderedMembers[i + 1];
      if (next) {
        const [nextMember] = next;
        expect(
          () =>
            composeQueueRepositoryFromPorts(db, bus, {
              ...ownPorts,
              [member]: foreignPorts[member],
              [nextMember]: foreignPorts[nextMember],
            }, { clock: systemClock, monotonicClock: nodeMonotonicClock }),
          `order pin ${member} before ${nextMember}`,
        ).toThrow(expectedText);
      }
    }

    // 2. ComposedQueueRepository preserves instanceof QueueRepository + attachOutbox / attachWatchdogJobsRepository guards.
    const composed = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    expect(composed).toBeInstanceOf(QueueRepository);
    expect(composed.sharesConnectionWith(db)).toBe(true);
    expect(composed.sharesConnectionWith(other)).toBe(false);

    let outboxErr: unknown;
    try {
      composed.attachOutbox(new OutboxHandler(other), testOutboxPorts(db).seatDirectory);
    } catch (err) {
      outboxErr = err;
    }
    expect(outboxErr).toBeInstanceOf(QueueRepositoryError);
    if (!(outboxErr instanceof QueueRepositoryError)) throw new Error("expected QueueRepositoryError");
    expect(outboxErr.code).toBe("outbox_db_mismatch");
    expect(outboxErr.message).toBe(
      "attachOutbox requires an OutboxHandler bound to the SAME database connection as the queue repository — a split DB breaks the atomic close+intent seam",
    );
    expect(() => { composed.attachWatchdogJobsRepository(new SqliteWatchdogJobs(other, systemClock)); }).toThrow(
      "QueueRepository: watchdog jobs must use the same database connection as db",
    );
    // Same-DB controls succeed.
    expect(() => { composed.attachWatchdogJobsRepository(new SqliteWatchdogJobs(db, systemClock)); }).not.toThrow();
    expect(() => { composed.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory); }).not.toThrow();

    // 3. OutboxPorts guard moved to adapters/sqlite-outbox-ports.ts with verbatim text.
    expect(() => { assertSqliteOutboxPortsShare(db, testOutboxPorts(db), "Owner"); }).not.toThrow();
    expect(() => { assertSqliteOutboxPortsShare(db, { ...testOutboxPorts(db), outbox: new OutboxHandler(other) }, "Owner"); },
    ).toThrow("Owner requires outboxPorts bound to the SAME database connection as its own db: a split DB breaks the atomic outbox writes");
    expect(() => { assertSqliteOutboxPortsShare(db, { ...testOutboxPorts(db), seatMessages: new MessageStore(other) }, "Owner"); },
    ).toThrow("Owner requires outboxPorts bound to the SAME database connection as its own db: a split DB breaks the atomic outbox writes");

    // 4. AttentionBoard connection guard via ComposedQueueRepository.isConnectionSharedBy (servesRepository retired).
    expect("servesRepository" in SqliteAttentionBoard.prototype).toBe(false);
    expect(new SqliteAttentionBoard(db).sharesConnectionWith(db)).toBe(true);
    expect(new SqliteAttentionBoard(db).sharesConnectionWith(other)).toBe(false);
    expect(() =>
      createApp({ ...createTestApp(db).appDependencies, attentionBoard: new SqliteAttentionBoard(other) }),
    ).toThrow("createApp: attentionBoard and queueRepo must share the same db handle");

    // 5. S30 INVARIANT (committed-before-heard, atomic rollback with 0 notifications, & seq order):
    //    (a) outer rollback of updateWithinTransaction leaves item pending and delivers 0 notifications.
    const itemA = await composed.create({
      sourceSession: "exec-cos@u11",
      destinationSession: "build-impl2@u11",
      body: "rollback check",
      nudge: false,
    });
    const rollbackHeard: PersistedEvent[] = [];
    const unsubRollback = bus.subscribe((ev) => rollbackHeard.push(ev));
    expect(() =>
      db.transaction(() => {
        const res = composed.updateWithinTransaction({
          qitemId: itemA.qitemId,
          actorSession: "build-impl2@u11",
          state: "in-progress",
          transitionNote: "outer rollback",
        });
        bus.notifySubscribers(res.persistedEvent);
        throw new Error("forced-outer-rollback");
      })(),
    ).toThrow("forced-outer-rollback");
    await Promise.resolve();
    unsubRollback();
    expect(rollbackHeard).toEqual([]);
    expect(composed.getById(itemA.qitemId)?.state).toBe("pending");

    //    (b) nested dependent auto-unpark inside db.transaction delivers after commit in strict ascending seq order.
    const blocker = await composed.create({
      sourceSession: "exec-cos@u11",
      destinationSession: "build-impl2@u11",
      body: "blocker",
      nudge: false,
    });
    const waiter = await composed.create({
      sourceSession: "exec-cos@u11",
      destinationSession: "build-impl3@u11",
      body: "waiter",
      nudge: false,
    });
    composed.update({
      qitemId: waiter.qitemId,
      actorSession: "build-impl3@u11",
      state: "blocked",
      blockedOn: blocker.qitemId,
      transitionNote: "waiting on blocker",
    });
    const receivedDuringClose: { event: PersistedEvent; inTransaction: boolean; visible: number }[] = [];
    const unsubscribeClose = bus.subscribe((ev) => {
      const row = db.prepare<[number], { n: number }>("SELECT COUNT(*) AS n FROM events WHERE seq = ?").get(ev.seq);
      receivedDuringClose.push({ event: ev, inTransaction: db.inTransaction, visible: row?.n ?? 0 });
    });
    const closedInTxn = db.transaction(() =>
      composed.updateWithinTransaction({
        qitemId: blocker.qitemId,
        actorSession: "build-impl2@u11",
        state: "done",
        closureReason: "no-follow-on",
        transitionNote: "done inside db.transaction",
      }),
    )();
    bus.notifySubscribers(closedInTxn.persistedEvent);
    unsubscribeClose();
    expect(composed.getById(waiter.qitemId)?.state).toBe("pending");
    expect(receivedDuringClose.map((r) => [r.event.type, "qitemId" in r.event ? r.event.qitemId : null])).toEqual([
      ["queue.updated", waiter.qitemId],
      ["queue.updated", blocker.qitemId],
    ]);
    expect(receivedDuringClose.every((r) => !r.inTransaction && r.visible === 1)).toBe(true);
    expect(must(receivedDuringClose[0]).event.seq).toBeLessThan(must(receivedDuringClose[1]).event.seq);

    //    (c) recordForeignWakeReturn & recordNativeTargetReplaced deliver after commit in ascending seq order and emit 0 on outer rollback.
    const freshBus = new EventBus(new SqliteRigEventLog(other));
    const freshRepo = composeQueueRepository(other, freshBus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const wakeItem = await freshRepo.create({
      sourceSession: "exec-cos@u11",
      destinationSession: "build-impl2@u11",
      body: "committed wake return",
      nudge: false,
    });
    const heardWake: { event: PersistedEvent; inTransaction: boolean; visible: number }[] = [];
    freshBus.subscribe((ev) => {
      const row = other.prepare<[number], { n: number }>("SELECT COUNT(*) AS n FROM events WHERE seq = ?").get(ev.seq);
      heardWake.push({ event: ev, inTransaction: other.inTransaction, visible: row?.n ?? 0 });
    });
    expect(() =>
      other.transaction(() => {
        freshRepo.recordForeignWakeReturn(wakeItem.qitemId, "wake-rb", "replaced");
        throw new Error("wake-outer-rollback");
      })(),
    ).toThrow("wake-outer-rollback");
    await Promise.resolve();
    expect(heardWake).toEqual([]);
    freshRepo.recordForeignWakeReturn(wakeItem.qitemId, "wake-1", "replaced");
    freshRepo.recordNativeTargetReplaced(wakeItem.qitemId);
    expect(heardWake.map((h) => h.event.type)).toEqual(["queue.updated", "queue.updated"]);
    expect(heardWake.every((h) => !h.inTransaction && h.visible === 1)).toBe(true);
    expect(must(heardWake[0]).event.seq).toBeLessThan(must(heardWake[1]).event.seq);

    // 6. Event order parity in handoff(): queue.handed_off -> dependent queue.updated -> successor queue.created.
    const handoffSource = await composed.create({
      sourceSession: "exec-cos@u11",
      destinationSession: "build-impl2@u11",
      body: "handoff blocker",
      nudge: false,
    });
    const handoffWaiter = await composed.create({
      sourceSession: "exec-cos@u11",
      destinationSession: "build-impl3@u11",
      body: "handoff waiter",
      nudge: false,
    });
    composed.update({
      qitemId: handoffWaiter.qitemId,
      actorSession: "build-impl3@u11",
      state: "blocked",
      blockedOn: handoffSource.qitemId,
      transitionNote: "waiting on handoff source",
    });
    const handoffEvents: PersistedEvent[] = [];
    const unsubHandoff = bus.subscribe((ev) => handoffEvents.push(ev));
    const handedOff = await composed.handoff({
      qitemId: handoffSource.qitemId,
      fromSession: "build-impl2@u11",
      toSession: "build-impl3@u11",
      body: "successor",
      nudge: false,
    });
    unsubHandoff();
    expect(handoffEvents.map((e) => [e.type, "qitemId" in e ? e.qitemId : null])).toEqual([
      ["queue.handed_off", handoffSource.qitemId],
      ["queue.updated", handoffWaiter.qitemId],
      ["queue.created", handedOff.created.qitemId],
    ]);

    // 7. Best-effort stageWakeIntent savepoint inside create(): a mid-staging SQLite failure rolls back ONLY the wake intent.
    const savepointDb = openDb();
    const savepointBus = new EventBus(new SqliteRigEventLog(savepointDb));
    const savepointRepo = composeQueueRepository(savepointDb, savepointBus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    class PartialFailOutbox extends OutboxHandler {
      override record(
        input: Parameters<OutboxHandler["record"]>[0],
        target: Parameters<OutboxHandler["record"]>[1],
      ): ReturnType<OutboxHandler["record"]> {
        // Insert a real outbox row on savepointDb, then throw so only the nested savepoint rolls it back.
        super.record(input, target);
        throw new Error("boom-after-outbox-insert");
      }
    }
    savepointRepo.attachOutbox(new PartialFailOutbox(savepointDb), testOutboxPorts(savepointDb).seatDirectory);
    const savepointItem = await savepointRepo.create({
      sourceSession: "exec-cos@u11",
      destinationSession: "build-impl2@u11",
      body: "survives wake staging failure",
      nudge: true,
    });
    expect(savepointRepo.getById(savepointItem.qitemId)?.body).toBe("survives wake staging failure");
    expect(savepointDb.prepare("SELECT COUNT(*) AS count FROM outbox_entries").get()).toEqual({ count: 0 });

    // 8. Condition 4 unreachability pin for the deleted legacy closure overdue guard:
    //    transitionLog is readonly, written once from queuePorts.transitions, and composeQueueRepositoryFromPorts
    //    calls assertSqliteQueuePortsShare before new QueueRepository(...).
    const repoSource = ts.createSourceFile(
      "domain/queue-repository.ts",
      readFileSync(nodePath.join(SRC, "domain/queue-repository.ts"), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    let transitionLogReadonly = false;
    const transitionLogWrites: string[] = [];
    const visitRepo = (node: ts.Node): void => {
      if (ts.isPropertyDeclaration(node) && node.name.getText(repoSource) === "transitionLog") {
        transitionLogReadonly = (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Readonly) !== 0;
      }
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        node.left.getText(repoSource) === "this.transitionLog"
      ) {
        transitionLogWrites.push(node.right.getText(repoSource));
      }
      ts.forEachChild(node, visitRepo);
    };
    visitRepo(repoSource);
    expect(transitionLogReadonly).toBe(true);
    expect(transitionLogWrites).toEqual(["queuePorts.transitions"]);

    const adapterSource = ts.createSourceFile(
      "adapters/sqlite-queue-ports.ts",
      readFileSync(nodePath.join(SRC, "adapters/sqlite-queue-ports.ts"), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    let assertPos = -1;
    let newPos = -1;
    const visitAdapter = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "assertSqliteQueuePortsShare") {
        if (assertPos === -1) assertPos = node.getStart(adapterSource);
      }
      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "QueueRepository") {
        if (newPos === -1) newPos = node.getStart(adapterSource);
      }
      ts.forEachChild(node, visitAdapter);
    };
    visitAdapter(adapterSource);
    expect(assertPos).toBeGreaterThan(-1);
    expect(newPos).toBeGreaterThan(assertPos);
    expect(() =>
      composeQueueRepositoryFromPorts(db, bus, {
        ...sqliteQueuePorts(db),
        transitions: new SqliteQueueTransitions(other),
      }, { clock: systemClock, monotonicClock: nodeMonotonicClock }),
    ).toThrow("QueueRepository: queuePorts.transitions must share the repository's database connection");

    // Mint check to ensure mintQitemId stays exercised cleanly without unused import warnings.
    expect(mintQitemId(savepointItem.qitemId)).toBe(savepointItem.qitemId);
  });

  it("S30 (workspaces-pocg.9 Path A) AST boundary: adapters/sqlite-queue-ports.ts invokes zero transitional EventBus seams and persists via appendEventInTransaction", () => {
    const adapterPath = nodePath.join(SRC, "adapters/sqlite-queue-ports.ts");
    const sf = ts.createSourceFile(adapterPath, readFileSync(adapterPath, "utf8"), ts.ScriptTarget.Latest, true);
    const identifiers: Set<string> = new Set();
    const calls: Map<string, number> = new Map();
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) identifiers.add(node.text);
      if (ts.isCallExpression(node)) {
        const expr = node.expression;
        const name = ts.isIdentifier(expr)
          ? expr.text
          : ts.isPropertyAccessExpression(expr)
            ? expr.name.text
            : null;
        if (name) calls.set(name, (calls.get(name) ?? 0) + 1);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    for (const forbidden of ["withNotifyEnvelope", "persistWithinTransaction", "registerPersistedWithinActiveEnvelope"]) {
      expect(identifiers.has(forbidden), `forbidden seam token ${forbidden}`).toBe(false);
    }
    expect(calls.get("appendEventInTransaction") ?? 0).toBeGreaterThanOrEqual(3);
  });

  it("S30 (workspaces-pocg.9 Path A) INVARIANT (committed-before-heard, seq order, & zero-notification rollback) across recordInTransaction, recordAutoRegisteredInTransaction, and runWithEventEnvelope", async () => {
    const db = openDb();
    const bus = new EventBus(new SqliteRigEventLog(db));
    const repo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    interface Seen {
      type: string;
      qitemId: string | null;
      seq: number;
      inTransaction: boolean;
      visible: number;
    }
    const seen: Seen[] = [];
    bus.subscribe((ev) => {
      const row = db.prepare<[number], { n: number }>("SELECT COUNT(*) AS n FROM events WHERE seq = ?").get(ev.seq);
      seen.push({
        type: ev.type,
        qitemId: "qitemId" in ev && typeof ev.qitemId === "string" ? ev.qitemId : null,
        seq: ev.seq,
        inTransaction: db.inTransaction,
        visible: row?.n ?? 0,
      });
    });
    const eventCount = (): number => (db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM events").get()?.n ?? 0);

    // 1. recordInTransaction (updateWithinTransaction): outer rollback delivers 0 notifications and leaves DB byte-identical.
    const itemA = await repo.create({
      sourceSession: "exec-cos@u11",
      destinationSession: "build-impl3@u11",
      body: "s30 recordInTransaction",
      nudge: false,
    });
    seen.length = 0;
    const eventsBeforeA = eventCount();
    expect(() =>
      db.transaction(() => {
        const res = repo.updateWithinTransaction({
          qitemId: itemA.qitemId,
          actorSession: "build-impl3@u11",
          state: "in-progress",
          transitionNote: "rolled back",
        });
        bus.notifySubscribers(res.persistedEvent);
        throw new Error("outer-rollback-a");
      })(),
    ).toThrow("outer-rollback-a");
    await Promise.resolve();
    expect(seen).toEqual([]);
    expect(repo.getById(itemA.qitemId)?.state).toBe("pending");
    expect(eventCount()).toBe(eventsBeforeA);

    // 2. recordAutoRegisteredInTransaction (dependent auto-unpark): outer rollback -> 0 notifications; commit -> waiter then blocker after commit in ascending seq order.
    const blocker = await repo.create({
      sourceSession: "exec-cos@u11",
      destinationSession: "build-impl2@u11",
      body: "s30 blocker",
      nudge: false,
    });
    const waiter = await repo.create({
      sourceSession: "exec-cos@u11",
      destinationSession: "build-impl3@u11",
      body: "s30 waiter",
      nudge: false,
    });
    repo.update({
      qitemId: waiter.qitemId,
      actorSession: "build-impl3@u11",
      state: "blocked",
      blockedOn: blocker.qitemId,
      transitionNote: "waiting on blocker",
    });
    seen.length = 0;
    const eventsBeforeAuto = eventCount();
    expect(() =>
      db.transaction(() => {
        const res = repo.updateWithinTransaction({
          qitemId: blocker.qitemId,
          actorSession: "build-impl2@u11",
          state: "done",
          closureReason: "no-follow-on",
          transitionNote: "rolled back auto-unpark",
        });
        bus.notifySubscribers(res.persistedEvent);
        throw new Error("outer-rollback-auto");
      })(),
    ).toThrow("outer-rollback-auto");
    await Promise.resolve();
    expect(seen).toEqual([]);
    expect(repo.getById(blocker.qitemId)?.state).toBe("pending");
    expect(repo.getById(waiter.qitemId)?.state).toBe("blocked");
    expect(eventCount()).toBe(eventsBeforeAuto);

    seen.length = 0;
    const committedClose = db.transaction(() =>
      repo.updateWithinTransaction({
        qitemId: blocker.qitemId,
        actorSession: "build-impl2@u11",
        state: "done",
        closureReason: "no-follow-on",
        transitionNote: "committed auto-unpark",
      }),
    )();
    bus.notifySubscribers(committedClose.persistedEvent);
    expect(repo.getById(waiter.qitemId)?.state).toBe("pending");
    expect(seen.map((s) => [s.type, s.qitemId])).toEqual([
      ["queue.updated", waiter.qitemId],
      ["queue.updated", blocker.qitemId],
    ]);
    expect(seen.every((s) => !s.inTransaction && s.visible === 1)).toBe(true);
    expect(must(seen[0]).seq).toBeLessThan(must(seen[1]).seq);

    // 3. runWithEventEnvelope (recordForeignWakeReturn & recordNativeTargetReplaced): outer rollback -> 0 notifications; commit -> after commit in ascending seq order.
    const wakeItem = await repo.create({
      sourceSession: "exec-cos@u11",
      destinationSession: "build-impl3@u11",
      body: "s30 wake return",
      nudge: false,
    });
    seen.length = 0;
    const eventsBeforeWake = eventCount();
    expect(() =>
      db.transaction(() => {
        repo.recordForeignWakeReturn(wakeItem.qitemId, "wake-s30-rb", "replaced");
        repo.recordNativeTargetReplaced(wakeItem.qitemId);
        throw new Error("outer-rollback-wake");
      })(),
    ).toThrow("outer-rollback-wake");
    await Promise.resolve();
    expect(seen).toEqual([]);
    expect(eventCount()).toBe(eventsBeforeWake);

    seen.length = 0;
    repo.recordForeignWakeReturn(wakeItem.qitemId, "wake-s30-ok", "replaced");
    repo.recordNativeTargetReplaced(wakeItem.qitemId);
    expect(seen.map((s) => [s.type, s.qitemId])).toEqual([
      ["queue.updated", wakeItem.qitemId],
      ["queue.updated", wakeItem.qitemId],
    ]);
    expect(seen.every((s) => !s.inTransaction && s.visible === 1)).toBe(true);
    expect(must(seen[0]).seq).toBeLessThan(must(seen[1]).seq);

    // 4. Inner SQLite trigger abort on events propagates and rolls back atomically with 0 notifications (recordInTransaction & runWithEventEnvelope).
    const abortItem = await repo.create({
      sourceSession: "exec-cos@u11",
      destinationSession: "build-impl3@u11",
      body: "s30 trigger abort",
      nudge: false,
    });
    const transitionsBeforeAbort = repo.listTransitions(abortItem.qitemId).length;
    const eventsBeforeAbort = eventCount();
    seen.length = 0;
    db.exec(`
      CREATE TEMP TRIGGER fail_queue_updated_event
      BEFORE INSERT ON events
      WHEN NEW.type = 'queue.updated'
      BEGIN
        SELECT RAISE(ABORT, 's30 events insert aborted');
      END;
    `);
    try {
      expect(() =>
        db.transaction(() =>
          repo.updateWithinTransaction({
            qitemId: abortItem.qitemId,
            actorSession: "build-impl3@u11",
            state: "in-progress",
            transitionNote: "must abort on events insert",
          }),
        )(),
      ).toThrow("s30 events insert aborted");
      expect(repo.getById(abortItem.qitemId)?.state).toBe("pending");
      expect(repo.listTransitions(abortItem.qitemId)).toHaveLength(transitionsBeforeAbort);
      expect(eventCount()).toBe(eventsBeforeAbort);

      expect(() => { repo.recordForeignWakeReturn(abortItem.qitemId, "wake-abort", "replaced"); }).toThrow(
        "s30 events insert aborted",
      );
      expect(repo.listTransitions(abortItem.qitemId)).toHaveLength(transitionsBeforeAbort);
      expect(eventCount()).toBe(eventsBeforeAbort);
    } finally {
      db.exec(`DROP TRIGGER IF EXISTS temp.fail_queue_updated_event;`);
    }
    await Promise.resolve();
    expect(seen).toEqual([]);
  });
});
