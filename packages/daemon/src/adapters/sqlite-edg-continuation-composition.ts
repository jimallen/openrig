// workspaces-q0ygw.3.3 & workspaces-q0ygw.3.4 (EDG P3d/P3e): SQLite composition adapter for local & cross-host
// queue handoff --on-receipt continuations.
// Composes QueueRepository + SqliteEdgGraphStore + WorkflowStepTrails + WorkflowRuntime + SessionTransport + RemoteDaemonClient
// over one shared SQLite connection while keeping QueueRepository and domain/edg strictly decoupled (INV-QUEUE-DECOUPLED).
// Thin persistence & transport adapter only: all execution-ID, receipt, fallback, handoff, close, and recovery policies
// live in domain/edg-continuation/edg-continuation-service.ts.
import { seatOwnerRigOf } from "../domain/session-name.js";
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { resolveSessionCodeModeForEdg } from "./sqlite-edg-graph-store.js";
import { fallbackCauseOfContinuationReason, type FallbackCause } from "../domain/edg/ports.js";
import type {
  EdgGraphStore,
  QueueReceiptObservation,
  ResolvedRigAction,
  StepReceipt,
  StoredEdgCertificate,
  StoredEdgExecution,
  StoredEdgGraph,
} from "../domain/edg/ports.js";
import {
  EdgContinuationError,
  EdgContinuationService,
  buildActionStepReceipt,
  buildAsyncCrossHostHandoffPlan,
  buildCompletedStepExecution,
  buildFailedStepExecution,
  buildFallbackWakeFailureExecution,
  buildFallbackWakePlan,
  buildRunningStepExecution,
  buildSkippedSiblingExecutions,
  buildSyncQueueClosePlan,
  buildSyncQueueHandoffPlan,
  continuationExecutionIdOf,
  continuationStepExecutionMode,
  extractWatchedQitemIds,
  listActiveRemoteWatchesForGraph,
  parseRootWatchTarget,
  type AsyncRigActionCloseLocalSource,
  type ClaimedAsyncStep,
  type ContinuationDecision,
  type ContinuationHandoffOutcome,
  type ContinuationHandoffPayload,
  type ContinuationQueueItemSnapshot,
  type ContinuationQueuePriority,
  type CrossHostHandoffCommitOutcome,
  type CrossHostHandoffSourcePlan,
  type EdgContinuationCommitter,
  type EvaluateAndClaimOutcome,
  type FallbackWakePlan,
  type InterruptedClaimRecoveryPlan,
  type PreparedCrossHostContinuation,
  type RemoteObservedReceiptContext,
} from "../domain/edg-continuation/ports.js";
import {
  getSelfHostId,
  resolveHost,
  type HostRegistryLoadResult,
  type RemoteDaemonClient,
} from "../domain/hosts/ports.js";
import type { QueueItem, QueueRepository } from "../domain/queue-repository.js";
import { wakeIntentIdOf } from "../domain/queue-repository.js";
import { isTerminalState, planCrossHostHandoff } from "../domain/queue/ports.js";
import type { QitemId } from "../domain/qitem-id.js";
import type { PersistedEvent } from "../domain/rig-event-types.js";
import type { SessionTransport } from "../domain/session-transport.js";
import { markableIdPart } from "../domain/seat-messaging/ports.js";
import type { EventBus } from "../domain/event-bus.js";
import type { WorkflowRuntime } from "../domain/workflow/workflow-runtime.js";
import type { WorkflowStepTrails } from "../domain/workflow/workflow-step-trails.js";
import { timeTextOf, type Clock, type Instant, type TimeText } from "../domain/time-values.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";

const REMOTE_HANDOFF_DEADLINE_MS = 10_000;

export interface EdgContinuationCompositionDeps {
  readonly db: Database.Database;
  readonly queueRepo: QueueRepository;
  readonly edgGraphStore: EdgGraphStore;
  readonly workflowStepTrails?: WorkflowStepTrails | undefined;
  readonly workflowRuntime?: WorkflowRuntime | undefined;
  readonly sessionTransport?: SessionTransport | undefined;
  readonly eventBus?: EventBus | undefined;
  readonly remoteClient?: RemoteDaemonClient | undefined;
  readonly hostRegistry?: (() => HostRegistryLoadResult) | undefined;
  readonly selfHostId?: (() => string | null) | undefined;
  readonly clock: Clock;
  readonly onError?: ((context: string, err: unknown) => void) | undefined;
}

function readWorkflowAcceptanceVerdict(trails: WorkflowStepTrails | undefined, qitemId: QitemId): string | undefined {
  if (!trails?.listByPriorQitemId) return undefined;
  const entries = trails.listByPriorQitemId(qitemId);
  for (const entry of entries) {
    const acc = entry.closureEvidence?.["acceptance"];
    if (acc && typeof acc === "object" && !Array.isArray(acc)) {
      const verdict = (acc as Record<string, unknown>)["verdict"];
      if (typeof verdict === "string" && verdict.trim().length > 0) {
        return verdict;
      }
    }
  }
  return undefined;
}

/**
 * workspaces-pnwex: the rig a continuation graph belongs to, by the one rule every EDG stamp uses: the rig of its author's
 * member@rig seat (seatOwnerRigOf); a human-class or virtual-domain author (human@kernel, mike@external) owns none.
 */
function continuationRigOf(session: string | null): string | null {
  return session ? (seatOwnerRigOf(session) ?? null) : null;
}

class SqliteEdgContinuationCommitter implements EdgContinuationCommitter<QueueItem> {
  private readonly db: Database.Database;
  private readonly queueRepo: QueueRepository;
  private readonly edgGraphStore: EdgGraphStore;
  private readonly workflowStepTrails?: WorkflowStepTrails | undefined;
  private readonly workflowRuntime?: WorkflowRuntime | undefined;
  private readonly sessionTransport?: SessionTransport | undefined;
  private readonly remoteClient?: RemoteDaemonClient | undefined;
  private readonly hostRegistry?: (() => HostRegistryLoadResult) | undefined;
  private readonly selfHostId: () => string | null;
  private readonly clock: Clock;
  private readonly onError: (context: string, err: unknown) => void;

  constructor(deps: EdgContinuationCompositionDeps) {
    this.db = deps.db;
    this.queueRepo = deps.queueRepo;
    this.edgGraphStore = deps.edgGraphStore;
    this.workflowStepTrails = deps.workflowStepTrails;
    this.workflowRuntime = deps.workflowRuntime;
    this.sessionTransport = deps.sessionTransport;
    this.remoteClient = deps.remoteClient;
    this.hostRegistry = deps.hostRegistry;
    this.selfHostId = deps.selfHostId ?? getSelfHostId;
    this.clock = deps.clock;
    this.onError =
      deps.onError ??
      ((context, err) => {
        console.error(`[edg-continuation] ${context}: ${err instanceof Error ? err.message : String(err)}`);
      });
  }

  commitHandoffWithContinuation(input: {
    readonly handoff: Omit<ContinuationHandoffPayload, "onReceipt">;
    readonly bindGraph: (rootQitemId: QitemId) => {
      readonly graphId: string;
      readonly graphHash: string;
      readonly specJson: string;
    };
  }): ContinuationHandoffOutcome<QueueItem> {
    const { handoff, bindGraph } = input;
    const nowText = timeTextOf(this.clock.now());

    const committed = this.db.transaction(() => {
      const txResult = handoff.mode === "handoff_and_complete"
        ? this.queueRepo.handoffAndCompleteWithinTransaction({
            qitemId: handoff.qitemId,
            fromSession: handoff.fromSession,
            toSession: handoff.toSession,
            body: handoff.body,
            transitionNote: handoff.transitionNote,
            priority: handoff.priority,
            tier: handoff.tier,
            tags: handoff.tags,
            targetRepo: handoff.targetRepo,
            summary: handoff.summary,
            evidenceRef: handoff.evidenceRef,
            nudge: handoff.nudge,
            ...(handoff.steer === true ? { steer: true } : {}),
            identityProvenance: handoff.identityProvenance ?? null,
          })
        : this.queueRepo.handoffWithinTransaction({
            qitemId: handoff.qitemId,
            fromSession: handoff.fromSession,
            toSession: handoff.toSession,
            body: handoff.body,
            transitionNote: handoff.transitionNote,
            priority: handoff.priority,
            tier: handoff.tier,
            tags: handoff.tags,
            targetRepo: handoff.targetRepo,
            summary: handoff.summary,
            evidenceRef: handoff.evidenceRef,
            nudge: handoff.nudge,
            ...(handoff.steer === true ? { steer: true } : {}),
            identityProvenance: handoff.identityProvenance ?? null,
          });
      const bound = bindGraph(txResult.created.qitemId);
      this.edgGraphStore.insertGraph({
        graphId: bound.graphId,
        graphHash: bound.graphHash,
        scope: { kind: "queue_continuation" },
        rigId: continuationRigOf(handoff.fromSession),
        ownerSession: handoff.fromSession,
        workflowInstanceId: null,
        rootQitemId: txResult.created.qitemId,
        specJson: bound.specJson,
        status: { kind: "active" },
        codeMode: resolveSessionCodeModeForEdg(this.db, handoff.fromSession),
        createdAt: nowText,
        updatedAt: nowText,
      });
      return { txResult, bound };
    }).immediate();

    // Strictly post-commit event publish + durable wake-intent delivery.
    this.queueRepo.publishCommittedEventsAndWake(committed.txResult.persistedEvents, committed.txResult.wakeIntentOutboxId);

    return {
      closed: committed.txResult.closed,
      created: committed.txResult.created,
      continuation: {
        graphId: committed.bound.graphId,
        graphHash: committed.bound.graphHash,
        rootQitemId: committed.txResult.created.qitemId,
        status: "active",
      },
    };
  }

  planCrossHostHandoffSource(input: {
    readonly qitemId: QitemId;
    readonly toSession: string;
    readonly hostId: string;
    readonly overrides: {
      readonly body?: string | undefined;
      readonly priority?: ContinuationQueuePriority | undefined;
      readonly tier?: string | undefined;
      readonly tags?: string[] | undefined;
      readonly targetRepo?: string | undefined;
    };
  }): CrossHostHandoffSourcePlan {
    const source = this.queueRepo.getById(input.qitemId);
    if (!source) return { kind: "not_found" };
    const plan = planCrossHostHandoff(source, {
      toSession: input.toSession,
      hostId: input.hostId,
      overrides: input.overrides,
    });
    if (plan.kind === "conflict") {
      return {
        kind: "conflict",
        existingClosureTarget: plan.existingClosureTarget,
        attemptedClosureTarget: plan.attemptedClosureTarget,
      };
    }
    return {
      kind: "ready",
      successorId: plan.successorId,
      successor: plan.successor,
    };
  }

  getGraphById(graphId: string): StoredEdgGraph | null {
    return this.edgGraphStore.getGraph(graphId);
  }

  listGraphExecutions(graphId: string): readonly StoredEdgExecution[] {
    return this.edgGraphStore.listExecutions(graphId);
  }

  commitCrossHostHandoffWithContinuation(input: {
    readonly qitemId: QitemId;
    readonly fromSession: string;
    readonly toSession: string;
    readonly terminalState: "handed-off" | "done";
    readonly transitionNote?: string | undefined;
    readonly prepared: PreparedCrossHostContinuation;
  }): CrossHostHandoffCommitOutcome<QueueItem> {
    const { prepared } = input;
    const nowText = timeTextOf(this.clock.now());

    const committed = this.db.transaction(() => {
      const closedRes = this.queueRepo.closeCrossHostHandoffSourceWithinTransaction({
        qitemId: input.qitemId,
        fromSession: input.fromSession,
        toSession: input.toSession,
        closureTarget: prepared.rootTarget,
        terminalState: input.terminalState,
        transitionNote: input.transitionNote,
      });
      const inserted = this.edgGraphStore.insertGraphIfAbsent({
        graphId: prepared.graphId,
        graphHash: prepared.graphHash,
        scope: { kind: "queue_continuation" },
        rigId: continuationRigOf(input.fromSession),
        ownerSession: input.fromSession,
        workflowInstanceId: null,
        rootQitemId: prepared.rootTarget,
        specJson: prepared.specJson,
        status: { kind: "active" },
        codeMode: resolveSessionCodeModeForEdg(this.db, input.fromSession),
        createdAt: nowText,
        updatedAt: nowText,
      });
      if (!inserted) {
        const existing = this.edgGraphStore.getGraph(prepared.graphId);
        if (existing && existing.graphHash !== prepared.graphHash) {
          throw new EdgContinuationError(
            "continuation_redrive_conflict",
            `Cross-host continuation ${prepared.graphId} already exists with graph_hash=${existing.graphHash}; refusing mismatched re-drive graph_hash=${prepared.graphHash}.`,
            { graphId: prepared.graphId, existingGraphHash: existing.graphHash, attemptedGraphHash: prepared.graphHash },
          );
        }
      }
      return closedRes;
    })();

    if (committed.persistedEvents.length > 0) {
      this.queueRepo.publishCommittedEventsAndWake(committed.persistedEvents, null);
    }

    return {
      closed: committed.item,
      absorbed: committed.absorbed,
      continuation: {
        graphId: prepared.graphId,
        graphHash: prepared.graphHash,
        rootQitemId: prepared.successorId,
        status: "active",
      },
    };
  }

  commitDurableFallbackWake(plan: FallbackWakePlan): { readonly qitemId: QitemId } {
    const committed = this.db.transaction(() => {
      const created = this.queueRepo.createWithinTransaction({
        sourceSession: plan.sourceSession,
        destinationSession: plan.destinationSession,
        body: plan.body,
        priority: plan.priority,
        tags: [...plan.tags],
        summary: plan.summary,
        evidenceRef: plan.evidenceRef,
        nudge: plan.nudge,
        identityProvenance: plan.identityProvenance,
      });
      this.queueRepo.stageWakeIntent(created.qitemId, plan.sourceSession, plan.destinationSession, null, plan.nudge);
      return {
        qitemId: created.qitemId,
        events: [created.persistedEvent],
        wakeOutboxId: wakeIntentIdOf(created.qitemId),
      };
    }).immediate();

    this.queueRepo.publishCommittedEventsAndWake(committed.events, committed.wakeOutboxId);
    return { qitemId: committed.qitemId };
  }

  abortContinuationWithFallbackInTransaction(
    graphId: string,
    reason: string,
    detail: string,
  ): boolean {
    let postCommitEvents: PersistedEvent[] = [];
    const postCommitWake: { outboxId: string | null } = { outboxId: null };

    const aborted = this.db.transaction((): boolean => {
      const graph = this.edgGraphStore.getGraph(graphId);
      if (graph?.status.kind !== "active") return false;
      const nowText = timeTextOf(this.clock.now());
      const fb = this.stageFallbackWakeInTxn(graphId, buildFallbackWakePlan(graph, reason, detail), nowText, fallbackCauseOfContinuationReason(reason));
      if (!fb.committed) return false;
      postCommitEvents = fb.events;
      postCommitWake.outboxId = fb.wakeOutboxId;
      return true;
    }).immediate();

    if (postCommitEvents.length > 0 || postCommitWake.outboxId !== null) {
      this.queueRepo.publishCommittedEventsAndWake(postCommitEvents, postCommitWake.outboxId);
    }
    return aborted;
  }

  listActiveContinuations(): readonly StoredEdgGraph[] {
    return this.edgGraphStore.listActiveGraphsByScope({ kind: "queue_continuation" });
  }

  listWatchedQitemIds(graph: StoredEdgGraph): readonly QitemId[] {
    const executions = this.edgGraphStore.listExecutions(graph.graphId);
    const remoteTargets = new Set(listActiveRemoteWatchesForGraph(graph, executions).map((w) => w.qitemId));
    const rootParsed = parseRootWatchTarget(graph.rootQitemId);
    if (rootParsed && rootParsed.remoteHostId !== null) {
      remoteTargets.add(rootParsed.qitemId);
    }
    return [...extractWatchedQitemIds(graph.rootQitemId, executions)]
      .filter((qid) => !remoteTargets.has(qid as QitemId)) as QitemId[];
  }

  readQueueItemState(qitemId: QitemId): string | null {
    return this.queueRepo.getById(qitemId)?.state ?? null;
  }

  private stageFallbackWakeInTxn(
    graphId: string,
    wakePlan: FallbackWakePlan | null,
    nowText: TimeText,
    cause: FallbackCause,
  ): { readonly committed: boolean; readonly events: PersistedEvent[]; readonly wakeOutboxId: string | null } {
    const swapped = this.edgGraphStore.compareAndSwapGraphStatus(
      graphId,
      { kind: "active" },
      { kind: "aborted_fallback", cause },
      nowText,
    );
    if (!swapped) {
      return { committed: false, events: [], wakeOutboxId: null };
    }
    if (!wakePlan) {
      return { committed: true, events: [], wakeOutboxId: null };
    }
    const createdRes = this.runInSavepoint(() => {
      const created = this.queueRepo.createWithinTransaction({
        sourceSession: wakePlan.sourceSession,
        destinationSession: wakePlan.destinationSession,
        body: wakePlan.body,
        priority: wakePlan.priority,
        tags: [...wakePlan.tags],
        summary: wakePlan.summary,
        evidenceRef: wakePlan.evidenceRef,
        nudge: wakePlan.nudge,
        identityProvenance: wakePlan.identityProvenance,
      });
      this.queueRepo.stageWakeIntent(created.qitemId, wakePlan.sourceSession, wakePlan.destinationSession, null, wakePlan.nudge);
      return created;
    });
    if (!createdRes.ok) {
      // Never roll back the graph to stuck "active" and never silently swallow: record durable failed status + diagnostic execution row + log.
      this.edgGraphStore.updateGraphStatus(graphId, { kind: "failed" }, nowText);
      this.edgGraphStore.insertExecutionIfAbsent(buildFallbackWakeFailureExecution(graphId, createdRes.detail, nowText));
      this.onError(`stageFallbackWakeInTxn(${graphId})`, new Error(createdRes.detail));
      return { committed: true, events: [], wakeOutboxId: null };
    }
    return {
      committed: true,
      events: [createdRes.value.persistedEvent],
      wakeOutboxId: wakeIntentIdOf(createdRes.value.qitemId),
    };
  }

  private persistSkippedSiblingsInTxn(skipped: readonly StoredEdgExecution[]): void {
    for (const row of skipped) {
      this.edgGraphStore.insertExecutionIfAbsent(row);
    }
  }

  /** Run a synchronous queue mutation inside a SQLite SAVEPOINT so partial writes roll back cleanly on error. */
  private runInSavepoint<T>(fn: () => T): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly detail: string } {
    this.db.exec("SAVEPOINT edg_sync_step");
    try {
      const value = fn();
      this.db.exec("RELEASE SAVEPOINT edg_sync_step");
      return { ok: true, value };
    } catch (err) {
      this.db.exec("ROLLBACK TO SAVEPOINT edg_sync_step");
      this.db.exec("RELEASE SAVEPOINT edg_sync_step");
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  }

  evaluateAndClaimInTransaction(
    graphId: string,
    _closedQitemId: QitemId,
    decide: (ctx: {
      readonly graph: StoredEdgGraph;
      readonly executions: readonly StoredEdgExecution[];
      readonly receiptOf: (qitemId: string) => QueueReceiptObservation | undefined;
    }) => ContinuationDecision,
    buildCertificate: (input: {
      readonly graphId: string;
      readonly graphHash: string;
      readonly step: ClaimedAsyncStep["step"];
      readonly resolvedAction: ResolvedRigAction;
      readonly receipt: StepReceipt;
      readonly predecessorReceipts: readonly StepReceipt[];
      readonly now: Instant;
    }) => StoredEdgCertificate,
    remoteContext?: RemoteObservedReceiptContext,
  ): EvaluateAndClaimOutcome {
    let postCommitEvents: PersistedEvent[] = [];
    const postCommitWake: { outboxId: string | null } = { outboxId: null };

    const outcome = this.db.transaction((): EvaluateAndClaimOutcome => {
      const graph = this.edgGraphStore.getGraph(graphId);
      if (graph?.status.kind !== "active") return { kind: "noop" };
      const executions = this.edgGraphStore.listExecutions(graphId);
      const now = this.clock.now();
      const nowText = timeTextOf(now);

      const receiptOf = (qid: string): QueueReceiptObservation | undefined => {
        if (qid === remoteContext?.qitemId) {
          return remoteContext.observation;
        }
        const item = this.queueRepo.getById(qid as QitemId);
        if (!item) return undefined;
        const acceptanceVerdict = readWorkflowAcceptanceVerdict(this.workflowStepTrails, qid as QitemId);
        return acceptanceVerdict !== undefined ? { state: item.state, acceptanceVerdict } : { state: item.state };
      };

      const decision = decide({ graph, executions, receiptOf });
      if (decision.kind === "ignore") return { kind: "noop" };

      if (decision.kind === "complete_graph") {
        this.edgGraphStore.compareAndSwapGraphStatus(graphId, { kind: "active" }, { kind: "completed" }, nowText);
        return { kind: "noop" };
      }

      if (decision.kind === "fallback") {
        const wakePlan = buildFallbackWakePlan(graph, decision.reason, decision.detail);
        const fb = this.stageFallbackWakeInTxn(graphId, wakePlan, nowText, fallbackCauseOfContinuationReason(decision.reason));
        if (!fb.committed) return { kind: "noop" };
        postCommitEvents = fb.events;
        postCommitWake.outboxId = fb.wakeOutboxId;
        return { kind: "fallback_committed", graphId, reason: decision.reason };
      }

      // decision.kind === "fire"
      const action = decision.resolvedAction;
      const mode = continuationStepExecutionMode(action);
      const runningRow = buildRunningStepExecution({ graphId, stepId: decision.step.id, startedAt: nowText });
      const claimed = this.edgGraphStore.insertExecutionIfAbsent(runningRow);
      if (!claimed) return { kind: "noop" };

      const commitSyncFailure = (detail: string): EvaluateAndClaimOutcome => {
        const reason = "action_failed";
        const fullDetail = `aborted_fallback (${reason}): continuation step "${decision.step.id}" (${action.verb}) failed: ${detail}`;
        this.edgGraphStore.updateExecution(
          buildFailedStepExecution({
            graphId,
            stepId: decision.step.id,
            reason,
            detail: fullDetail,
            startedAt: nowText,
            finishedAt: nowText,
          }),
        );
        const fb = this.stageFallbackWakeInTxn(graphId, buildFallbackWakePlan(graph, reason, fullDetail), nowText, fallbackCauseOfContinuationReason(reason));
        postCommitEvents = fb.events;
        postCommitWake.outboxId = fb.wakeOutboxId;
        return { kind: "fallback_committed", graphId, reason };
      };

      const commitSyncSuccess = (successorQitemId?: QitemId): EvaluateAndClaimOutcome => {
        const receipt = buildActionStepReceipt(decision.step.id, successorQitemId);
        this.edgGraphStore.updateExecution(
          buildCompletedStepExecution({
            graphId,
            stepId: decision.step.id,
            receipt,
            startedAt: nowText,
            finishedAt: nowText,
          }),
        );
        const cert = buildCertificate({
          graphId,
          graphHash: graph.graphHash,
          step: decision.step,
          resolvedAction: action,
          receipt,
          predecessorReceipts: decision.predecessorReceipts,
          now,
        });
        this.edgGraphStore.insertCertificate(cert);
        this.persistSkippedSiblingsInTxn(buildSkippedSiblingExecutions(graphId, decision.untakenSiblingSteps, nowText));
        if (decision.willCompleteGraph) {
          this.edgGraphStore.compareAndSwapGraphStatus(graphId, { kind: "active" }, { kind: "completed" }, nowText);
        }
        return {
          kind: "completed_sync",
          graphId,
          stepId: decision.step.id,
          ...(successorQitemId ? { successorQitemId } : {}),
        };
      };

      // Synchronous atomic local `queue.handoff` inside Transaction 1 (supports local OR polled remote closed source).
      if (mode === "sync_queue_handoff" && action.verb === "queue.handoff") {
        const localSource = this.queueRepo.getById(action.qitemId as QitemId);
        const source: ContinuationQueueItemSnapshot | null =
          localSource ?? (action.qitemId === remoteContext?.qitemId ? remoteContext.snapshot : null);
        if (!source) {
          return commitSyncFailure(`watched qitem ${action.qitemId} not found`);
        }
        const actor = graph.ownerSession ?? "daemon:edg";
        const plan = buildSyncQueueHandoffPlan(action, source, actor);
        const execResult = this.runInSavepoint(() => {
          if (plan.mode === "create_successor") {
            const created = this.queueRepo.createWithinTransaction(plan.input);
            this.queueRepo.stageWakeIntent(created.qitemId, plan.input.sourceSession, plan.input.destinationSession, null, true);
            return {
              successorQitemId: created.qitemId,
              events: [created.persistedEvent],
              wakeOutboxId: wakeIntentIdOf(created.qitemId),
            };
          }
          const txRes = plan.mode === "handoff_and_complete"
            ? this.queueRepo.handoffAndCompleteWithinTransaction(plan.input)
            : this.queueRepo.handoffWithinTransaction(plan.input);
          return {
            successorQitemId: txRes.created.qitemId,
            events: txRes.persistedEvents,
            wakeOutboxId: txRes.wakeIntentOutboxId,
          };
        });
        if (!execResult.ok) {
          return commitSyncFailure(execResult.detail);
        }
        postCommitEvents = execResult.value.events;
        postCommitWake.outboxId = execResult.value.wakeOutboxId;
        return commitSyncSuccess(execResult.value.successorQitemId);
      }

      // Synchronous atomic `queue.close` inside Transaction 1 via updateWithinTransaction (zero split-txn crash window).
      if (mode === "sync_queue_close" && action.verb === "queue.close") {
        const current = this.queueRepo.getById(action.qitemId as QitemId);
        if (!current) {
          return commitSyncFailure(`qitem ${action.qitemId} not found`);
        }
        const actor = graph.ownerSession ?? "daemon:edg";
        const plan = buildSyncQueueClosePlan(action, current, actor, graphId);
        if (plan.kind === "update") {
          const execResult = this.runInSavepoint(() => this.queueRepo.updateWithinTransaction(plan.input));
          if (!execResult.ok) {
            return commitSyncFailure(execResult.detail);
          }
          postCommitEvents = execResult.value.persistedEvents;
        }
        return commitSyncSuccess();
      }

      // Truly async verb (`seat.send`, `workflow.project`, cross-host `queue.handoff`): return the committed single-fire claim.
      return {
        kind: "claimed_async",
        claim: {
          graphId,
          graphHash: graph.graphHash,
          ownerSession: graph.ownerSession ?? "daemon:edg",
          executionId: continuationExecutionIdOf(graphId, decision.step.id, 1),
          step: decision.step,
          resolvedAction: action,
          predecessorReceipts: decision.predecessorReceipts,
          untakenSiblingSteps: decision.untakenSiblingSteps,
          willCompleteGraph: decision.willCompleteGraph,
          startedAt: now,
          ...(remoteContext ? { remoteSnapshot: remoteContext.snapshot } : {}),
        },
      };
    }).immediate();

    if (postCommitEvents.length > 0 || postCommitWake.outboxId !== null) {
      this.queueRepo.publishCommittedEventsAndWake(postCommitEvents, postCommitWake.outboxId);
    }
    return outcome;
  }

  recoverInterruptedClaimsInTransaction(
    graphId: string,
    planRecovery: (
      graph: StoredEdgGraph,
      executions: readonly StoredEdgExecution[],
      nowText: TimeText,
    ) => InterruptedClaimRecoveryPlan | null,
  ): boolean {
    let postCommitEvents: PersistedEvent[] = [];
    const postCommitWake: { outboxId: string | null } = { outboxId: null };

    const recovered = this.db.transaction((): boolean => {
      const graph = this.edgGraphStore.getGraph(graphId);
      if (graph?.status.kind !== "active") return false;
      const executions = this.edgGraphStore.listExecutions(graphId);
      const nowText = timeTextOf(this.clock.now());
      const plan = planRecovery(graph, executions, nowText);
      if (!plan) return false;
      for (const failedRow of plan.failedExecutions) {
        this.edgGraphStore.updateExecution(failedRow);
      }
      const fb = this.stageFallbackWakeInTxn(graphId, plan.fallbackWakePlan, nowText, fallbackCauseOfContinuationReason(plan.reason));
      if (!fb.committed) return false;
      postCommitEvents = fb.events;
      postCommitWake.outboxId = fb.wakeOutboxId;
      return true;
    }).immediate();

    if (postCommitEvents.length > 0 || postCommitWake.outboxId !== null) {
      this.queueRepo.publishCommittedEventsAndWake(postCommitEvents, postCommitWake.outboxId);
    }
    return recovered;
  }

  async executeAsyncRigAction(claim: ClaimedAsyncStep): Promise<
    | { readonly ok: true; readonly detail?: string; readonly successorQitemId?: QitemId }
    | { readonly ok: false; readonly detail: string }
  > {
    const action = claim.resolvedAction;
    if (action.verb === "seat.send") {
      if (!this.sessionTransport) {
        return { ok: false, detail: "sessionTransport unavailable for seat.send" };
      }
      const res = await this.sessionTransport.send(action.to, action.message, {
        actorSession: claim.ownerSession,
        urgency: action.urgency === "urgent" ? "urgent" : "routine",
        deliveryId: `edg-cont-${markableIdPart(claim.graphId)}-${markableIdPart(claim.step.id)}`,
        auditPointer: claim.graphId,
      });
      if (!res.ok) {
        return { ok: false, detail: res.error ?? "seat.send failed" };
      }
      return { ok: true, detail: `sent to ${action.to}` };
    }

    if (action.verb === "workflow.project") {
      if (!this.workflowRuntime) {
        return { ok: false, detail: "workflowRuntime unavailable for workflow.project" };
      }
      const projected = await this.workflowRuntime.project({
        instanceId: action.workflowInstanceId,
        currentPacketId: action.qitemId as QitemId,
        exit: action.exit,
        resultNote: action.summary,
        actorSession: claim.ownerSession,
        identityProvenance: null,
      });
      return {
        ok: true,
        ...(projected.nextQitemId ? { successorQitemId: projected.nextQitemId } : {}),
        detail: `projected ${action.exit}`,
      };
    }

    if (action.verb === "queue.handoff" && action.host !== undefined) {
      if (!this.remoteClient || !this.hostRegistry) {
        return { ok: false, detail: "remoteClient/hostRegistry unavailable for cross-host queue.handoff" };
      }
      const reg = this.hostRegistry();
      if (!reg.ok) {
        return { ok: false, detail: `host registry unavailable: ${reg.error}` };
      }
      const resolved = resolveHost(reg.registry, action.host);
      if (!resolved.ok) {
        return { ok: false, detail: `host "${action.host}" not found: ${resolved.error}` };
      }
      if (resolved.host.transport !== "http") {
        return { ok: false, detail: `host "${action.host}" does not use http transport` };
      }
      const localSource = this.queueRepo.getById(action.qitemId as QitemId);
      const source: ContinuationQueueItemSnapshot | null =
        localSource ?? (claim.remoteSnapshot?.qitemId === action.qitemId ? claim.remoteSnapshot : null);
      if (!source) {
        return { ok: false, detail: `source qitem ${action.qitemId} not found for cross-host queue.handoff` };
      }
      const plan = buildAsyncCrossHostHandoffPlan(action, source, claim.ownerSession, this.selfHostId());
      const answer = await this.remoteClient.exchange(resolved.host, {
        kind: "create-far-queue-item",
        item: plan.item,
        deadlineMs: REMOTE_HANDOFF_DEADLINE_MS,
      });
      if (!answer.ok) {
        return { ok: false, detail: `remote create-far-queue-item on ${action.host} failed (${answer.kind}): ${answer.diagnostic}` };
      }
      const createdRec =
        answer.payload && typeof answer.payload === "object" && !Array.isArray(answer.payload)
          ? (answer.payload as Record<string, unknown>)
          : null;
      if (createdRec?.["qitemId"] !== plan.successorId) {
        return {
          ok: false,
          detail: `remote create-far-queue-item on ${action.host} returned mismatched qitemId (expected ${plan.successorId}, got ${String(createdRec?.["qitemId"])})`,
        };
      }
      const closeLocalSource: AsyncRigActionCloseLocalSource | undefined =
        localSource && !isTerminalState(localSource.state)
          ? {
              qitemId: localSource.qitemId,
              fromSession: claim.ownerSession,
              toSession: action.to,
              closureTarget: `${plan.successorId}@${action.host}`,
              terminalState: plan.sourceCloseState,
              transitionNote: action.note,
            }
          : undefined;
      return {
        ok: true,
        successorQitemId: plan.successorId,
        ...(closeLocalSource ? { closeLocalSource } : {}),
        detail: `forwarded ${plan.successorId}@${action.host}`,
      };
    }

    return { ok: false, detail: `unsupported async rig_action verb ${action.verb}` };
  }

  commitAsyncStepSuccess(input: {
    readonly claim: ClaimedAsyncStep;
    readonly completedExecution: StoredEdgExecution;
    readonly skippedSiblings: readonly StoredEdgExecution[];
    readonly certificate: StoredEdgCertificate;
    readonly closeLocalSource?: AsyncRigActionCloseLocalSource | undefined;
    readonly finishedAt: Instant;
  }): void {
    const { claim, completedExecution, skippedSiblings, certificate, closeLocalSource, finishedAt } = input;
    const finishedText = timeTextOf(finishedAt);
    let postCommitEvents: PersistedEvent[] = [];
    this.db.transaction(() => {
      if (closeLocalSource) {
        const current = this.queueRepo.getById(closeLocalSource.qitemId);
        if (current && !isTerminalState(current.state)) {
          const closed = this.queueRepo.closeCrossHostHandoffSourceWithinTransaction(closeLocalSource);
          postCommitEvents = closed.persistedEvents;
        }
      }
      this.edgGraphStore.updateExecution(completedExecution);
      this.edgGraphStore.insertCertificate(certificate);
      this.persistSkippedSiblingsInTxn(skippedSiblings);
      if (claim.willCompleteGraph) {
        this.edgGraphStore.compareAndSwapGraphStatus(claim.graphId, { kind: "active" }, { kind: "completed" }, finishedText);
      }
    })();
    if (postCommitEvents.length > 0) {
      this.queueRepo.publishCommittedEventsAndWake(postCommitEvents, null);
    }
  }

  commitAsyncStepFailureWithFallback(input: {
    readonly claim: ClaimedAsyncStep;
    readonly failedExecution: StoredEdgExecution;
    readonly fallbackWakePlan: FallbackWakePlan | null;
    readonly finishedAt: Instant;
    readonly reason: string;
  }): void {
    const { claim, failedExecution, fallbackWakePlan, finishedAt, reason } = input;
    const finishedText = timeTextOf(finishedAt);
    let postCommitEvents: PersistedEvent[] = [];
    const postCommitWake: { outboxId: string | null } = { outboxId: null };

    this.db.transaction(() => {
      this.edgGraphStore.updateExecution(failedExecution);
      const fb = this.stageFallbackWakeInTxn(claim.graphId, fallbackWakePlan, finishedText, fallbackCauseOfContinuationReason(reason));
      postCommitEvents = fb.events;
      postCommitWake.outboxId = fb.wakeOutboxId;
    })();

    if (postCommitEvents.length > 0 || postCommitWake.outboxId !== null) {
      this.queueRepo.publishCommittedEventsAndWake(postCommitEvents, postCommitWake.outboxId);
    }
  }
}

export function composeEdgContinuationService(deps: EdgContinuationCompositionDeps): EdgContinuationService<QueueItem> {
  if (!sqliteConnectionOf(deps.edgGraphStore).sharesConnectionWith(deps.db)) {
    throw new Error("EdgContinuation: edgGraphStore must share the database connection with db");
  }
  if (!sqliteConnectionOf(deps.queueRepo.itemReads).sharesConnectionWith(deps.db)) {
    throw new Error("EdgContinuation: queueRepo must share the database connection with db");
  }
  const committer = new SqliteEdgContinuationCommitter(deps);
  return new EdgContinuationService<QueueItem>({
    committer,
    mintGraphId: () => `edg-cont-${randomUUID().replaceAll("-", "").slice(0, 16)}`,
    clock: deps.clock,
    onError: deps.onError,
  });
}
