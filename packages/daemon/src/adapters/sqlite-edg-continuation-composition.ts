// workspaces-q0ygw.3.3 (EDG P3d): SQLite composition adapter for local queue handoff --on-receipt continuations.
// Composes QueueRepository + SqliteEdgGraphStore + WorkflowStepTrails + WorkflowRuntime + SessionTransport over one shared
// SQLite connection while keeping QueueRepository and domain/edg strictly decoupled (INV-QUEUE-DECOUPLED).
// Thin persistence & transport adapter only: all execution-ID, receipt, fallback, handoff, close, and recovery policies
// live in domain/edg-continuation/edg-continuation-service.ts.
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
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
  EdgContinuationService,
  buildActionStepReceipt,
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
  type ClaimedAsyncStep,
  type ContinuationDecision,
  type ContinuationHandoffOutcome,
  type ContinuationHandoffPayload,
  type EdgContinuationCommitter,
  type EvaluateAndClaimOutcome,
  type FallbackWakePlan,
  type InterruptedClaimRecoveryPlan,
} from "../domain/edg-continuation/ports.js";
import type { QueueItem, QueueRepository } from "../domain/queue-repository.js";
import { wakeIntentIdOf } from "../domain/queue-repository.js";
import type { QitemId } from "../domain/qitem-id.js";
import type { PersistedEvent } from "../domain/rig-event-types.js";
import type { SessionTransport } from "../domain/session-transport.js";
import { markableIdPart } from "../domain/seat-messaging/ports.js";
import type { EventBus } from "../domain/event-bus.js";
import type { WorkflowRuntime } from "../domain/workflow/workflow-runtime.js";
import type { WorkflowStepTrails } from "../domain/workflow/workflow-step-trails.js";
import { instantOf, timeTextOf, type Instant, type TimeText } from "../domain/time-values.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";

export interface EdgContinuationCompositionDeps {
  readonly db: Database.Database;
  readonly queueRepo: QueueRepository;
  readonly edgGraphStore: EdgGraphStore;
  readonly workflowStepTrails?: WorkflowStepTrails | undefined;
  readonly workflowRuntime?: WorkflowRuntime | undefined;
  readonly sessionTransport?: SessionTransport | undefined;
  readonly eventBus?: EventBus | undefined;
  readonly now?: () => Instant;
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

function extractRigFromSession(session: string | null): string | null {
  if (!session) return null;
  const idx = session.indexOf("@");
  return idx > 0 && idx < session.length - 1 ? session.slice(idx + 1) : null;
}

class SqliteEdgContinuationCommitter implements EdgContinuationCommitter<QueueItem> {
  private readonly db: Database.Database;
  private readonly queueRepo: QueueRepository;
  private readonly edgGraphStore: EdgGraphStore;
  private readonly workflowStepTrails?: WorkflowStepTrails | undefined;
  private readonly workflowRuntime?: WorkflowRuntime | undefined;
  private readonly sessionTransport?: SessionTransport | undefined;
  private readonly now: () => Instant;
  private readonly onError: (context: string, err: unknown) => void;

  constructor(deps: EdgContinuationCompositionDeps) {
    this.db = deps.db;
    this.queueRepo = deps.queueRepo;
    this.edgGraphStore = deps.edgGraphStore;
    this.workflowStepTrails = deps.workflowStepTrails;
    this.workflowRuntime = deps.workflowRuntime;
    this.sessionTransport = deps.sessionTransport;
    this.now = deps.now ?? (() => instantOf(new Date()));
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
    const nowText = timeTextOf(this.now());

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
        rigId: extractRigFromSession(handoff.fromSession),
        ownerSession: handoff.fromSession,
        workflowInstanceId: null,
        rootQitemId: txResult.created.qitemId,
        specJson: bound.specJson,
        status: { kind: "active" },
        createdAt: nowText,
        updatedAt: nowText,
      });
      return { txResult, bound };
    })();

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

  listActiveContinuations(): readonly StoredEdgGraph[] {
    return this.edgGraphStore.listActiveGraphsByScope({ kind: "queue_continuation" });
  }

  listWatchedQitemIds(graph: StoredEdgGraph): readonly QitemId[] {
    const executions = this.edgGraphStore.listExecutions(graph.graphId);
    return [...extractWatchedQitemIds(graph.rootQitemId, executions)] as QitemId[];
  }

  readQueueItemState(qitemId: QitemId): string | null {
    return this.queueRepo.getById(qitemId)?.state ?? null;
  }

  private stageFallbackWakeInTxn(
    graphId: string,
    wakePlan: FallbackWakePlan | null,
    nowText: TimeText,
  ): { readonly committed: boolean; readonly events: PersistedEvent[]; readonly wakeOutboxId: string | null } {
    const swapped = this.edgGraphStore.compareAndSwapGraphStatus(
      graphId,
      { kind: "active" },
      { kind: "aborted_fallback" },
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
  ): EvaluateAndClaimOutcome {
    let postCommitEvents: PersistedEvent[] = [];
    let postCommitWakeOutboxId: string | null = null;

    const outcome = this.db.transaction((): EvaluateAndClaimOutcome => {
      const graph = this.edgGraphStore.getGraph(graphId);
      if (!graph || graph.status.kind !== "active") return { kind: "noop" };
      const executions = this.edgGraphStore.listExecutions(graphId);
      const now = this.now();
      const nowText = timeTextOf(now);

      const receiptOf = (qid: string): QueueReceiptObservation | undefined => {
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
        const fb = this.stageFallbackWakeInTxn(graphId, wakePlan, nowText);
        if (!fb.committed) return { kind: "noop" };
        postCommitEvents = fb.events;
        postCommitWakeOutboxId = fb.wakeOutboxId;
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
        const fb = this.stageFallbackWakeInTxn(graphId, buildFallbackWakePlan(graph, reason, fullDetail), nowText);
        postCommitEvents = fb.events;
        postCommitWakeOutboxId = fb.wakeOutboxId;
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

      // Synchronous atomic local `queue.handoff` inside Transaction 1 (with SAVEPOINT failure trapping into fallback).
      if (mode === "sync_queue_handoff" && action.verb === "queue.handoff") {
        const source = this.queueRepo.getById(action.qitemId as QitemId);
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
        postCommitWakeOutboxId = execResult.value.wakeOutboxId;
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

      // Truly async verb (`seat.send`, `workflow.project`): return the committed single-fire claim.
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
        },
      };
    })();

    if (postCommitEvents.length > 0 || postCommitWakeOutboxId !== null) {
      this.queueRepo.publishCommittedEventsAndWake(postCommitEvents, postCommitWakeOutboxId);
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
    let postCommitWakeOutboxId: string | null = null;

    const recovered = this.db.transaction((): boolean => {
      const graph = this.edgGraphStore.getGraph(graphId);
      if (!graph || graph.status.kind !== "active") return false;
      const executions = this.edgGraphStore.listExecutions(graphId);
      const nowText = timeTextOf(this.now());
      const plan = planRecovery(graph, executions, nowText);
      if (!plan) return false;
      for (const failedRow of plan.failedExecutions) {
        this.edgGraphStore.updateExecution(failedRow);
      }
      const fb = this.stageFallbackWakeInTxn(graphId, plan.fallbackWakePlan, nowText);
      if (!fb.committed) return false;
      postCommitEvents = fb.events;
      postCommitWakeOutboxId = fb.wakeOutboxId;
      return true;
    })();

    if (postCommitEvents.length > 0 || postCommitWakeOutboxId !== null) {
      this.queueRepo.publishCommittedEventsAndWake(postCommitEvents, postCommitWakeOutboxId);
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

    return { ok: false, detail: `unsupported async rig_action verb ${action.verb}` };
  }

  commitAsyncStepSuccess(input: {
    readonly claim: ClaimedAsyncStep;
    readonly completedExecution: StoredEdgExecution;
    readonly skippedSiblings: readonly StoredEdgExecution[];
    readonly certificate: StoredEdgCertificate;
    readonly finishedAt: Instant;
  }): void {
    const { claim, completedExecution, skippedSiblings, certificate, finishedAt } = input;
    const finishedText = timeTextOf(finishedAt);
    this.db.transaction(() => {
      this.edgGraphStore.updateExecution(completedExecution);
      this.edgGraphStore.insertCertificate(certificate);
      this.persistSkippedSiblingsInTxn(skippedSiblings);
      if (claim.willCompleteGraph) {
        this.edgGraphStore.compareAndSwapGraphStatus(claim.graphId, { kind: "active" }, { kind: "completed" }, finishedText);
      }
    })();
  }

  commitAsyncStepFailureWithFallback(input: {
    readonly claim: ClaimedAsyncStep;
    readonly failedExecution: StoredEdgExecution;
    readonly fallbackWakePlan: FallbackWakePlan | null;
    readonly finishedAt: Instant;
  }): void {
    const { claim, failedExecution, fallbackWakePlan, finishedAt } = input;
    const finishedText = timeTextOf(finishedAt);
    let postCommitEvents: PersistedEvent[] = [];
    let postCommitWakeOutboxId: string | null = null;

    this.db.transaction(() => {
      this.edgGraphStore.updateExecution(failedExecution);
      const fb = this.stageFallbackWakeInTxn(claim.graphId, fallbackWakePlan, finishedText);
      postCommitEvents = fb.events;
      postCommitWakeOutboxId = fb.wakeOutboxId;
    })();

    if (postCommitEvents.length > 0 || postCommitWakeOutboxId !== null) {
      this.queueRepo.publishCommittedEventsAndWake(postCommitEvents, postCommitWakeOutboxId);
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
    now: deps.now,
    onError: deps.onError,
  });
}
