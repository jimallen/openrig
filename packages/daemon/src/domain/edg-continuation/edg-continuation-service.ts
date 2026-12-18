// workspaces-q0ygw.3.3 (EDG P3d): pure domain orchestration for local queue handoff --on-receipt continuations.
// Lives outside domain/edg/ (keeping edg-domain-imports-census 100% pure) and outside QueueRepository
// (keeping INV-QUEUE-DECOUPLED and queue-outbox-u11-contract-census intact).
//
// Enforces:
//   - INV-CONT-RIG-ACTION-ONLY (validateContinuationGraph refuses exec steps before any queue mutation)
//   - INV-CONT-WATCHED-SCOPE (every literal qitem_id must be "$root" or sourceQitemId at attach time, and
//     every executed action/guard is strictly confined to { rootQitemId } U { minted successor qitems })
//   - INV-CONT-ATOMIC-ATTACH (delegates handoff + active EdgGraph insert to one transactional committer call)
//   - INV-CONT-SINGLE-FIRE-CAS (closed states via queue/ports.ts isClosedState; atomic CAS + PK execution claim)
//   - INV-CONT-ONE-ELIGIBLE-OR-FALLBACK (1 eligible -> fire + seat_wakeup CCS; 0 or >1 -> aborted_fallback + durable author wake)
//   - INV-CONT-SUCCESSOR-CHAIN (reconstructs predecessor StepReceipts & $successor_of:<node_id> across hops and restarts)
import {
  canonicalHash,
  certificateFor,
  evaluateGuard,
  guardQueueTargets,
  resolveQueueItemTarget,
  resolveRigAction,
  storedEdgCertificateOf,
  validateContinuationGraph,
  type ContinuationGraphSpec,
  type EdgRefusal,
  type GraphId,
  type GuardView,
  type QueueItemTarget,
  type QueueReceiptObservation,
  type ResolvedRigAction,
  type RigActionStep,
  type StepId,
  type StepReceipt,
  type StoredEdgCertificate,
  type StoredEdgExecution,
  type StoredEdgGraph,
} from "../edg/ports.js";
import {
  deriveCrossHostSuccessorId,
  inheritHandoffSuccessor,
  isClosedState,
  isTerminalState,
  type QueueState,
} from "../queue/ports.js";
import type { QitemId } from "../qitem-id.js";
import type { PersistedEvent } from "../rig-event-types.js";
import { timeTextOf, type Instant, type TimeText, type Clock } from "../time-values.js";

/** Symbolic root-qitem token authors may write in `--on-receipt` before the successor qitem is minted. */
export const CONTINUATION_ROOT_TOKEN = "$root";

/** Tag applied to durable author fallback queue items minted when a continuation halts. */
export const CONTINUATION_FALLBACK_TAG = "edg:continuation-fallback";

export type ContinuationQueuePriority = "critical" | "urgent" | "routine";

export function toContinuationQueuePriority(raw: string | undefined): ContinuationQueuePriority | undefined {
  return raw === "critical" || raw === "urgent" || raw === "routine" ? raw : undefined;
}

/** Single-owner execution row ID format for continuation steps. */
export function continuationExecutionIdOf(graphId: string, stepId: StepId | string, attempt = 1): string {
  return `${graphId}:${stepId}:${String(attempt)}`;
}

/** Domain-owned dispatch mode: local queue mutations execute atomically inside Transaction 1; transport/workflow verbs are async. */
export type ContinuationStepExecutionMode = "sync_queue_handoff" | "sync_queue_close" | "async";

export function continuationStepExecutionMode(action: ResolvedRigAction): ContinuationStepExecutionMode {
  if (action.verb === "queue.handoff" && action.host === undefined) return "sync_queue_handoff";
  if (action.verb === "queue.close") return "sync_queue_close";
  return "async";
}

/** Single-owner StepReceipt constructor for completed continuation rig_action steps. */
export function buildActionStepReceipt(stepId: StepId, successorQitemId?: QitemId): StepReceipt {
  return {
    stepId,
    attempt: 1,
    outcome: {
      kind: "action_completed",
      ...(successorQitemId ? { successorQitemId } : {}),
    },
    stdoutTail: "",
    stderrTail: "",
    stdoutComplete: true,
    stderrComplete: true,
  };
}

/** Single-owner StoredEdgExecution constructor for an in-flight claim row. */
export function buildRunningStepExecution(input: {
  readonly graphId: string;
  readonly stepId: StepId;
  readonly startedAt: TimeText;
}): StoredEdgExecution {
  return {
    executionId: continuationExecutionIdOf(input.graphId, input.stepId, 1),
    graphId: input.graphId,
    nodeId: input.stepId,
    attempt: 1,
    status: { kind: "running" },
    exitCode: null,
    stdoutTail: null,
    stderrTail: null,
    spillPath: null,
    receiptHash: "",
    startedAt: input.startedAt,
    finishedAt: null,
  };
}

/** Single-owner StoredEdgExecution constructor for a completed continuation step row. */
export function buildCompletedStepExecution(input: {
  readonly graphId: string;
  readonly stepId: StepId;
  readonly receipt: StepReceipt;
  readonly startedAt: TimeText;
  readonly finishedAt: TimeText;
}): StoredEdgExecution {
  return {
    executionId: continuationExecutionIdOf(input.graphId, input.stepId, 1),
    graphId: input.graphId,
    nodeId: input.stepId,
    attempt: 1,
    status: { kind: "ok" },
    exitCode: 0,
    stdoutTail: serializeStepReceipt(input.receipt),
    stderrTail: null,
    spillPath: null,
    receiptHash: canonicalHash(input.receipt),
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
  };
}

/** Single-owner StoredEdgExecution constructor for a failed continuation step row. */
export function buildFailedStepExecution(input: {
  readonly executionId?: string;
  readonly graphId: string;
  readonly stepId: StepId | string;
  readonly attempt?: number;
  readonly reason: string;
  readonly detail: string;
  readonly startedAt: TimeText;
  readonly finishedAt: TimeText;
}): StoredEdgExecution {
  const attempt = input.attempt ?? 1;
  return {
    executionId: input.executionId ?? continuationExecutionIdOf(input.graphId, input.stepId, attempt),
    graphId: input.graphId,
    nodeId: input.stepId,
    attempt,
    status: { kind: "failed" },
    exitCode: null,
    stdoutTail: null,
    stderrTail: input.detail,
    spillPath: null,
    receiptHash: canonicalHash({ stepId: input.stepId, failed: input.reason }),
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
  };
}

/** Single-owner StoredEdgExecution constructors for untaken sibling branches watching an already-closed qitem. */
export function buildSkippedSiblingExecutions(
  graphId: string,
  siblingIds: readonly StepId[],
  nowText: TimeText,
): readonly StoredEdgExecution[] {
  return siblingIds.map((sid) => ({
    executionId: continuationExecutionIdOf(graphId, sid, 1),
    graphId,
    nodeId: sid,
    attempt: 1,
    status: { kind: "skipped" },
    exitCode: null,
    stdoutTail: null,
    stderrTail: null,
    spillPath: null,
    receiptHash: canonicalHash({ stepId: sid, skipped: true }),
    startedAt: nowText,
    finishedAt: nowText,
  }));
}

/** Durable fallback queue-item payload authored by the domain when a continuation transitions to `aborted_fallback`. */
export interface FallbackWakePlan {
  readonly sourceSession: string;
  readonly destinationSession: string;
  readonly body: string;
  readonly priority: ContinuationQueuePriority;
  readonly tags: readonly string[];
  readonly summary: string;
  readonly evidenceRef: string;
  readonly nudge: true;
  readonly identityProvenance: null;
}

export function buildFallbackWakePlan(
  graph: StoredEdgGraph,
  reason: string,
  detail: string,
): FallbackWakePlan | null {
  if (!graph.ownerSession) return null;
  return {
    sourceSession: "daemon:edg",
    destinationSession: graph.ownerSession,
    body: detail,
    priority: "urgent",
    tags: [CONTINUATION_FALLBACK_TAG, `edg:graph:${graph.graphId}`, `edg:reason:${reason}`],
    summary: `EDG continuation ${graph.graphId} halted (${reason}); author wake required.`,
    evidenceRef: `edg:graph:${graph.graphId}`,
    nudge: true,
    identityProvenance: null,
  };
}

/** Durable diagnostic execution row recorded when even creating the author fallback wake fails (never silently dropped). */
export function buildFallbackWakeFailureExecution(
  graphId: string,
  detail: string,
  nowText: TimeText,
): StoredEdgExecution {
  return buildFailedStepExecution({
    executionId: continuationExecutionIdOf(graphId, "__fallback__", 1),
    graphId,
    stepId: "__fallback__",
    reason: "fallback_wake_failed",
    detail: `fallback wake creation failed: ${detail}`,
    startedAt: nowText,
    finishedAt: nowText,
  });
}

/** Source queue-item fields needed by domain handoff/close planners (keeps domain/edg-continuation free of QueueRepository). */
export interface ContinuationQueueItemSnapshot {
  readonly qitemId: QitemId;
  readonly state: QueueState;
  readonly body: string;
  readonly priority: string;
  readonly tier: string | null;
  readonly tags: string[] | null;
  readonly chainOfRecord: string[] | null;
  readonly targetRepo: string | null;
}

export type SyncQueueHandoffPlan =
  | {
      readonly mode: "handoff" | "handoff_and_complete";
      readonly input: {
        readonly qitemId: QitemId;
        readonly fromSession: string;
        readonly toSession: string;
        readonly body?: string | undefined;
        readonly transitionNote?: string | undefined;
        readonly priority?: ContinuationQueuePriority | undefined;
        readonly tier?: string | undefined;
        readonly tags?: string[] | undefined;
        readonly targetRepo?: string | null | undefined;
        readonly summary?: string | null | undefined;
        readonly evidenceRef?: string | null | undefined;
        readonly nudge: true;
        readonly identityProvenance: null;
      };
    }
  | {
      readonly mode: "create_successor";
      readonly input: {
        readonly sourceSession: string;
        readonly destinationSession: string;
        readonly body: string;
        readonly priority: ContinuationQueuePriority;
        readonly tier?: string | undefined;
        readonly tags?: string[] | undefined;
        readonly targetRepo: string | null;
        readonly handedOffFrom: QitemId;
        readonly chainOfRecord: string[];
        readonly summary: string | null;
        readonly evidenceRef: string | null;
        readonly nudge: true;
        readonly identityProvenance: null;
      };
    };

/**
 * Single-owner domain planner for synchronous local `queue.handoff` continuation steps.
 * Forwards all authored action fields (`body`, `priority`, `tier`, `tags`, `targetRepo`, `summary`, `evidenceRef`, `note`)
 * and NEVER inherits `source.summary` (matching `queue-handoff-successor.ts` rule: summary and evidenceRef are authored per handoff).
 */
export function buildSyncQueueHandoffPlan(
  action: Extract<ResolvedRigAction, { readonly verb: "queue.handoff" }>,
  source: ContinuationQueueItemSnapshot,
  actor: string,
): SyncQueueHandoffPlan {
  const priority = toContinuationQueuePriority(action.priority);
  const tags = action.tags ? [...action.tags] : undefined;
  if (!isTerminalState(source.state)) {
    return {
      mode: action.completeSource ? "handoff_and_complete" : "handoff",
      input: {
        qitemId: source.qitemId,
        fromSession: actor,
        toSession: action.to,
        ...(action.body !== undefined ? { body: action.body } : {}),
        ...(action.note !== undefined ? { transitionNote: action.note } : {}),
        ...(priority !== undefined ? { priority } : {}),
        ...(action.tier !== undefined ? { tier: action.tier } : {}),
        ...(tags !== undefined ? { tags } : {}),
        ...(action.targetRepo !== undefined ? { targetRepo: action.targetRepo } : {}),
        summary: action.summary ?? null,
        evidenceRef: action.evidenceRef ?? null,
        nudge: true,
        identityProvenance: null,
      },
    };
  }
  const inherited = inheritHandoffSuccessor(source, {
    ...(action.body !== undefined ? { body: action.body } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(action.tier !== undefined ? { tier: action.tier } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(action.targetRepo !== undefined ? { targetRepo: action.targetRepo } : {}),
  });
  return {
    mode: "create_successor",
    input: {
      sourceSession: actor,
      destinationSession: action.to,
      body: inherited.body,
      priority: toContinuationQueuePriority(inherited.priority) ?? "routine",
      ...(inherited.tier !== null ? { tier: inherited.tier } : {}),
      ...(inherited.tags !== null ? { tags: [...inherited.tags] } : {}),
      targetRepo: inherited.targetRepo,
      handedOffFrom: source.qitemId,
      chainOfRecord: [...inherited.chainOfRecord],
      summary: action.summary ?? action.note ?? null,
      evidenceRef: action.evidenceRef ?? null,
      nudge: true,
      identityProvenance: null,
    },
  };
}

export type SyncQueueClosePlan =
  | { readonly kind: "already_closed"; readonly state: QueueState }
  | {
      readonly kind: "update";
      readonly input: {
        readonly qitemId: QitemId;
        readonly actorSession: string;
        readonly state: QueueState;
        readonly closureReason?: string | undefined;
        readonly closureTarget?: string | undefined;
        readonly transitionNote: string;
        readonly summary?: string | null | undefined;
        readonly evidenceRef?: string | null | undefined;
        readonly viaDaemonInternal: true;
      };
    };

/** Single-owner domain planner for synchronous atomic `queue.close` continuation steps. */
export function buildSyncQueueClosePlan(
  action: Extract<ResolvedRigAction, { readonly verb: "queue.close" }>,
  current: Pick<ContinuationQueueItemSnapshot, "qitemId" | "state">,
  actor: string,
  graphId: string,
): SyncQueueClosePlan {
  if (isTerminalState(current.state) || current.state === action.state) {
    return { kind: "already_closed", state: current.state };
  }
  const closureReason = action.closureReason ?? (action.state === "done" ? "no-follow-on" : undefined);
  return {
    kind: "update",
    input: {
      qitemId: current.qitemId,
      actorSession: actor,
      state: action.state,
      ...(closureReason !== undefined ? { closureReason } : {}),
      ...(action.closureTarget !== undefined ? { closureTarget: action.closureTarget } : {}),
      transitionNote: action.note ?? `closed by EDG continuation ${graphId}`,
      ...(action.summary !== undefined ? { summary: action.summary } : {}),
      ...(action.evidenceRef !== undefined ? { evidenceRef: action.evidenceRef } : {}),
      viaDaemonInternal: true,
    },
  };
}

/** Boot-time domain recovery plan for pre-crash orphaned `"running"` async step claims (DDD-004). */
export interface InterruptedClaimRecoveryPlan {
  readonly reason: "interrupted_async_step";
  readonly detail: string;
  readonly failedExecutions: readonly StoredEdgExecution[];
  readonly fallbackWakePlan: FallbackWakePlan | null;
}

export function planInterruptedClaimRecovery(
  graph: StoredEdgGraph,
  executions: readonly StoredEdgExecution[],
  nowText: TimeText,
): InterruptedClaimRecoveryPlan | null {
  if (graph.status.kind !== "active") return null;
  const orphaned = executions.filter((e) => e.status.kind === "running");
  if (orphaned.length === 0) return null;
  const stepNames = orphaned.map((e) => e.nodeId).join(", ");
  const reason = "interrupted_async_step" as const;
  const detail = `aborted_fallback (${reason}): daemon restarted while async continuation step(s) [${stepNames}] were in-flight; author wake required.`;
  const failedExecutions = orphaned.map((exec) =>
    buildFailedStepExecution({
      executionId: exec.executionId,
      graphId: exec.graphId,
      stepId: exec.nodeId,
      attempt: exec.attempt,
      reason,
      detail,
      startedAt: exec.startedAt,
      finishedAt: nowText,
    }),
  );
  return {
    reason,
    detail,
    failedExecutions,
    fallbackWakePlan: buildFallbackWakePlan(graph, reason, detail),
  };
}

export type EdgContinuationErrorCode =
  | "continuation_invalid"
  | "continuation_unwatched_qitem"
  | "continuation_cross_host_unsupported"
  | "continuation_redrive_conflict";

/** Deterministic cross-host continuation graph ID keyed by deterministic successor ID (INV-CROSSHOST-ID-DETERMINISM). */
export function crossHostContinuationGraphIdOf(successorId: QitemId): string {
  return `edg-xh-${successorId}`;
}

/** Format cross-host watched root key `<successorId>@<hostId>` (mirrors MH3 closure_target convention). */
export function formatCrossHostRootTarget(successorId: QitemId, hostId: string): string {
  return `${successorId}@${hostId}`;
}

/** Parse `edg_graphs.root_qitem_id` into concrete `qitemId` and optional `remoteHostId` (null = local). */
export function parseRootWatchTarget(
  rootQitemId: string | null,
): { readonly qitemId: QitemId; readonly remoteHostId: string | null } | null {
  if (!rootQitemId) return null;
  const at = rootQitemId.lastIndexOf("@");
  if (at > 0 && at < rootQitemId.length - 1) {
    return {
      qitemId: rootQitemId.slice(0, at) as QitemId,
      remoteHostId: rootQitemId.slice(at + 1),
    };
  }
  return { qitemId: rootQitemId as QitemId, remoteHostId: null };
}

export interface RemoteWatchTarget {
  readonly graphId: string;
  readonly qitemId: QitemId;
  readonly hostId: string;
  readonly graphCreatedAt: TimeText;
  readonly watchStartedAt: TimeText;
  readonly ownerSession: string | null;
}

export interface PreparedCrossHostContinuation {
  readonly graphId: string;
  readonly graphHash: string;
  readonly successorId: QitemId;
  readonly hostId: string;
  readonly rootTarget: string;
  readonly specJson: string;
}

export interface CrossHostHandoffCommitOutcome<TItem = unknown> {
  readonly closed: TItem;
  readonly absorbed: boolean;
  readonly continuation: AttachedContinuationSummary;
}

export interface RemoteObservedReceiptContext {
  readonly qitemId: QitemId;
  readonly hostId: string;
  readonly observation: QueueReceiptObservation;
  readonly snapshot: ContinuationQueueItemSnapshot;
}

export interface AsyncCrossHostHandoffPlan {
  readonly hostId: string;
  readonly successorId: QitemId;
  readonly sourceCloseState: "handed-off" | "done";
  readonly item: {
    readonly qitemId: QitemId;
    readonly sourceSession: string;
    readonly destinationSession: string;
    readonly text: string;
    readonly priority: ContinuationQueuePriority;
    readonly tier?: string | undefined;
    readonly tags: readonly string[];
    readonly chainOfRecord: readonly string[];
    readonly handedOffFrom: QitemId;
    readonly targetRepo: string | null;
    readonly summary: string | null;
    readonly evidenceRef: string | null;
    readonly nudge: true;
  };
}

/** Single-owner domain planner for step-level cross-host `queue.handoff` (`action.host !== undefined`). */
export function buildAsyncCrossHostHandoffPlan(
  action: Extract<ResolvedRigAction, { readonly verb: "queue.handoff" }>,
  source: ContinuationQueueItemSnapshot,
  actor: string,
  selfHostId: string | null,
): AsyncCrossHostHandoffPlan {
  const hostId = action.host;
  if (hostId === undefined) {
    throw new Error("buildAsyncCrossHostHandoffPlan requires action.host to be defined");
  }
  const successorId = deriveCrossHostSuccessorId(source.qitemId, action.to, hostId);
  const priority = toContinuationQueuePriority(action.priority);
  const inherited = inheritHandoffSuccessor(source, {
    ...(action.body !== undefined ? { body: action.body } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(action.tier !== undefined ? { tier: action.tier } : {}),
    ...(action.tags ? { tags: [...action.tags] } : {}),
    ...(action.targetRepo !== undefined ? { targetRepo: action.targetRepo } : {}),
  });
  const baseTags = inherited.tags ? [...inherited.tags] : [];
  const candidateProvenance =
    selfHostId && selfHostId.length > 0 ? ["cross-host", `from-host:${selfHostId}`] : ["cross-host"];
  const provenanceTags = candidateProvenance.filter((t) => !baseTags.includes(t));
  const stampedSource =
    actor.split("@").length === 2 && selfHostId && selfHostId.length > 0 ? `${actor}@${selfHostId}` : actor;
  let sourceCloseState: "handed-off" | "done" = "handed-off";
  if (action.completeSource) {
    sourceCloseState = "done";
  }
  return {
    hostId,
    successorId,
    sourceCloseState,
    item: {
      qitemId: successorId,
      sourceSession: stampedSource,
      destinationSession: action.to,
      text: inherited.body,
      priority: toContinuationQueuePriority(inherited.priority) ?? "routine",
      ...(inherited.tier !== null ? { tier: inherited.tier } : {}),
      tags: [...baseTags, ...provenanceTags],
      chainOfRecord: [...inherited.chainOfRecord],
      handedOffFrom: source.qitemId,
      targetRepo: inherited.targetRepo,
      summary: action.summary ?? action.note ?? null,
      evidenceRef: action.evidenceRef ?? null,
      nudge: true,
    },
  };
}

export function buildIndeterminateCrossHostWakePlan(input: {
  readonly sourceQitemId: QitemId;
  readonly fromSession: string;
  readonly toSession: string;
  readonly hostId: string;
  readonly successorId: QitemId;
  readonly detail: string;
}): FallbackWakePlan {
  const target = formatCrossHostRootTarget(input.successorId, input.hostId);
  return {
    sourceSession: "daemon:edg",
    destinationSession: input.fromSession,
    body: `aborted_fallback (remote_outcome_unknown): cross-host --on-receipt handoff of ${input.sourceQitemId} to ${input.toSession} on host ${input.hostId} (target ${target}) ended with indeterminate remote outcome: ${input.detail}. Local source was kept open for safe re-drive; verify remote state before retrying.`,
    priority: "urgent",
    tags: [
      CONTINUATION_FALLBACK_TAG,
      "edg:reason:remote_outcome_unknown",
      `edg:target:${target}`,
    ],
    summary: `Cross-host --on-receipt handoff ${target} indeterminate; author wake required.`,
    evidenceRef: `edg:target:${target}`,
    nudge: true,
    identityProvenance: null,
  };
}

export class EdgContinuationError extends Error {
  readonly code: EdgContinuationErrorCode;
  readonly details?: Record<string, unknown> | undefined;

  constructor(code: EdgContinuationErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "EdgContinuationError";
    this.code = code;
    this.details = details;
  }
}

export interface AttachedContinuationSummary {
  readonly graphId: string;
  readonly graphHash: string;
  readonly rootQitemId: QitemId;
  readonly status: "active";
}

export interface ContinuationHandoffPayload {
  readonly qitemId: QitemId;
  readonly fromSession: string;
  readonly toSession: string;
  readonly mode: "handoff" | "handoff_and_complete";
  readonly body?: string | undefined;
  readonly transitionNote?: string | undefined;
  readonly priority?: "critical" | "urgent" | "routine" | undefined;
  readonly tier?: string | undefined;
  readonly tags?: string[] | undefined;
  readonly targetRepo?: string | null | undefined;
  readonly summary?: string | null | undefined;
  readonly evidenceRef?: string | null | undefined;
  readonly nudge?: boolean | undefined;
  readonly steer?: boolean | undefined;
  readonly identityProvenance?: string | null | undefined;
  readonly onReceipt: unknown;
}

export interface ContinuationHandoffOutcome<TItem = unknown> {
  readonly closed: TItem;
  readonly created: TItem;
  readonly continuation: AttachedContinuationSummary;
}

export type ContinuationDecision =
  | { readonly kind: "ignore" }
  | { readonly kind: "complete_graph" }
  | {
      readonly kind: "fire";
      readonly step: RigActionStep;
      readonly resolvedAction: ResolvedRigAction;
      readonly predecessorReceipts: readonly StepReceipt[];
      readonly untakenSiblingSteps: readonly StepId[];
      readonly willCompleteGraph: boolean;
    }
  | {
      readonly kind: "fallback";
      readonly reason: "guard_miss" | "multiple_eligible_conflict" | "unwatched_qitem_refused" | "unresolved_successor" | "corrupt_spec";
      readonly detail: string;
    };

export interface ClaimedAsyncStep {
  readonly graphId: string;
  readonly graphHash: string;
  readonly ownerSession: string;
  readonly executionId: string;
  readonly step: RigActionStep;
  readonly resolvedAction: ResolvedRigAction;
  readonly predecessorReceipts: readonly StepReceipt[];
  readonly untakenSiblingSteps: readonly StepId[];
  readonly willCompleteGraph: boolean;
  readonly startedAt: Instant;
  readonly remoteSnapshot?: ContinuationQueueItemSnapshot | undefined;
}

export type EvaluateAndClaimOutcome =
  | { readonly kind: "noop" }
  | { readonly kind: "completed_sync"; readonly graphId: string; readonly stepId: StepId; readonly successorQitemId?: QitemId }
  | { readonly kind: "fallback_committed"; readonly graphId: string; readonly reason: string }
  | { readonly kind: "claimed_async"; readonly claim: ClaimedAsyncStep };

export interface AsyncRigActionCloseLocalSource {
  readonly qitemId: QitemId;
  readonly fromSession: string;
  readonly toSession: string;
  readonly closureTarget: string;
  readonly terminalState: "handed-off" | "done";
  readonly transitionNote?: string | undefined;
}

export type CrossHostHandoffSourcePlan =
  | { readonly kind: "not_found" }
  | {
      readonly kind: "conflict";
      readonly existingClosureTarget: string | null;
      readonly attemptedClosureTarget: string;
    }
  | {
      readonly kind: "ready";
      readonly successorId: QitemId;
      readonly successor: {
        readonly body: string;
        readonly priority: ContinuationQueuePriority;
        readonly tier: string | null;
        readonly tags: string[] | null;
        readonly chainOfRecord: string[];
        readonly targetRepo: string | null;
      };
    };

export type CrossHostSuccessorCreateResult<TRawFailure = unknown> =
  | { readonly ok: true; readonly payload: unknown }
  | {
      readonly ok: false;
      readonly failureClass: string;
      readonly detail: string;
      readonly remoteStatus?: number | undefined;
      readonly indeterminate?: boolean | undefined;
      readonly rawFailure?: TRawFailure | undefined;
    };

export type CrossHostHandoffWithContinuationResult<TItem = unknown, TRawFailure = unknown> =
  | { readonly kind: "not_found" }
  | {
      readonly kind: "conflict";
      readonly existingClosureTarget: string | null;
      readonly attemptedClosureTarget: string;
    }
  | {
      readonly kind: "indeterminate";
      readonly failureClass: string;
      readonly detail: string;
      readonly remoteStatus?: number | undefined;
      readonly fallbackWakeQitemId: QitemId;
    }
  | {
      readonly kind: "remote_failed";
      readonly failureClass: string;
      readonly detail: string;
      readonly remoteStatus?: number | undefined;
      readonly rawFailure?: TRawFailure | undefined;
    }
  | {
      readonly kind: "ok";
      readonly closed: TItem;
      readonly created: unknown;
      readonly continuation: AttachedContinuationSummary;
    };

/** Outbound persistence & action-execution port implemented at the SQLite composition edge (never inside domain/edg). */
export interface EdgContinuationCommitter<TItem = unknown> {
  /** Atomically execute the local handoff and insert the bound active continuation graph in ONE SQLite transaction. */
  commitHandoffWithContinuation(input: {
    readonly handoff: Omit<ContinuationHandoffPayload, "onReceipt">;
    readonly bindGraph: (rootQitemId: QitemId) => {
      readonly graphId: string;
      readonly graphHash: string;
      readonly specJson: string;
    };
  }): ContinuationHandoffOutcome<TItem>;

  /** Read the local source item and run `planCrossHostHandoff` (pre-forward conflict & inheritance planning). */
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
  }): CrossHostHandoffSourcePlan;

  /** Read one stored continuation graph by ID (used for pre-forward cross-host re-drive hash verification). */
  getGraphById(graphId: string): StoredEdgGraph | null;

  /** List stored executions for one continuation graph (used to derive active remote watches). */
  listGraphExecutions(graphId: string): readonly StoredEdgExecution[];

  /**
   * Atomically close the local cross-host source item and attach the deterministic origin-side continuation graph
   * in ONE SQLite transaction (absorbing identical re-drives with zero duplicate graphs, refusing mismatched hashes).
   */
  commitCrossHostHandoffWithContinuation(input: {
    readonly qitemId: QitemId;
    readonly fromSession: string;
    readonly toSession: string;
    readonly terminalState: "handed-off" | "done";
    readonly transitionNote?: string | undefined;
    readonly prepared: PreparedCrossHostContinuation;
  }): CrossHostHandoffCommitOutcome<TItem>;

  /** Durably persist and wake the author with a standalone fallback queue item (used for indeterminate remote creates). */
  commitDurableFallbackWake(plan: FallbackWakePlan): { readonly qitemId: QitemId };

  /** Atomically CAS an active continuation graph to `aborted_fallback` and wake `ownerSession` via `buildFallbackWakePlan`. */
  abortContinuationWithFallbackInTransaction(
    graphId: string,
    reason: string,
    detail: string,
  ): boolean;

  /** List all active `queue_continuation` graphs (both local and cross-host). */
  listActiveContinuations(): readonly StoredEdgGraph[];

  /** List all local qitem IDs watched by an active continuation graph (excludes remote-hosted targets). */
  listWatchedQitemIds(graph: StoredEdgGraph): readonly QitemId[];

  /** Read current state of a local watched qitem (used by boot reconciliation). */
  readQueueItemState(qitemId: QitemId): string | null;

  /**
   * Inside ONE SQLite transaction: re-read graph + executions + watched qitem receipts/verdicts,
   * invoke `decide`, and atomically either:
   *   - execute a synchronous local `queue.handoff` or `queue.close` + record execution + `seat_wakeup` CCS + optional graph completion
   *     (trapping QueueRepository/admission failures into `failed` + `aborted_fallback` + durable author wake),
   *   - claim an async verb (`seat.send` / `workflow.project` / cross-host `queue.handoff`) via `insertExecutionIfAbsent`, or
   *   - CAS `active -> aborted_fallback` + create durable fallback queue item waking `ownerSession`.
   */
  evaluateAndClaimInTransaction(
    graphId: string,
    closedQitemId: QitemId,
    decide: (ctx: {
      readonly graph: StoredEdgGraph;
      readonly executions: readonly StoredEdgExecution[];
      readonly receiptOf: (qitemId: string) => QueueReceiptObservation | undefined;
    }) => ContinuationDecision,
    buildCertificate: (input: {
      readonly graphId: string;
      readonly graphHash: string;
      readonly step: RigActionStep;
      readonly resolvedAction: ResolvedRigAction;
      readonly receipt: StepReceipt;
      readonly predecessorReceipts: readonly StepReceipt[];
      readonly now: Instant;
    }) => StoredEdgCertificate,
    remoteContext?: RemoteObservedReceiptContext,
  ): EvaluateAndClaimOutcome;

  /**
   * Boot-time interrupted-claim recovery (DDD-004): inside ONE SQLite transaction, re-read `graph` + `executions`,
   * invoke `planRecovery`, and if non-null atomically mark orphaned `"running"` rows `"failed"`, CAS `active -> aborted_fallback`,
   * and stage the durable author fallback wake item.
   */
  recoverInterruptedClaimsInTransaction(
    graphId: string,
    planRecovery: (
      graph: StoredEdgGraph,
      executions: readonly StoredEdgExecution[],
      nowText: TimeText,
    ) => InterruptedClaimRecoveryPlan | null,
  ): boolean;

  /** Execute an async `rig_action` verb (`seat.send` / `workflow.project` / cross-host `queue.handoff`) outside the SQLite transaction after winning the single-fire claim. */
  executeAsyncRigAction(claim: ClaimedAsyncStep): Promise<
    | {
        readonly ok: true;
        readonly detail?: string;
        readonly successorQitemId?: QitemId;
        readonly closeLocalSource?: AsyncRigActionCloseLocalSource | undefined;
      }
    | { readonly ok: false; readonly detail: string }
  >;

  /** Atomically commit `"ok"` + `seat_wakeup` CCS + untaken siblings + optional local source close + optional `"completed"` for a finished async step. */
  commitAsyncStepSuccess(input: {
    readonly claim: ClaimedAsyncStep;
    readonly completedExecution: StoredEdgExecution;
    readonly skippedSiblings: readonly StoredEdgExecution[];
    readonly certificate: StoredEdgCertificate;
    readonly closeLocalSource?: AsyncRigActionCloseLocalSource | undefined;
    readonly finishedAt: Instant;
  }): void;

  /** Atomically mark the async execution `"failed"`, CAS `active -> aborted_fallback`, and wake `ownerSession`. */
  commitAsyncStepFailureWithFallback(input: {
    readonly claim: ClaimedAsyncStep;
    readonly failedExecution: StoredEdgExecution;
    readonly fallbackWakePlan: FallbackWakePlan | null;
    readonly finishedAt: Instant;
    /** workspaces-q082e: the continuation reason; the committer records it as the graph's fallback cause. */
    readonly reason: string;
  }): void;
}

function actionTargetOf(step: RigActionStep): QueueItemTarget | null {
  switch (step.action.verb) {
    case "queue.handoff":
    case "queue.close":
    case "workflow.project":
      return step.action.qitem;
    case "seat.send":
      return null;
  }
}

/** Validate that every literal `qitem_id` in guards and actions belongs strictly to `allowedLiterals`. */
export function validateContinuationWatchedScope(
  spec: ContinuationGraphSpec,
  allowedLiterals: ReadonlySet<string>,
): { readonly ok: true } | { readonly ok: false; readonly unwatched: readonly string[] } {
  const targets: QueueItemTarget[] = [];
  for (const step of spec.steps) {
    targets.push(...guardQueueTargets(step.guard));
    const actTarget = actionTargetOf(step);
    if (actTarget) targets.push(actTarget);
  }
  const unwatched: string[] = [];
  for (const t of targets) {
    if (t.kind === "literal" && !allowedLiterals.has(t.qitemId) && !unwatched.includes(t.qitemId)) {
      unwatched.push(t.qitemId);
    }
  }
  return unwatched.length === 0 ? { ok: true } : { ok: false, unwatched };
}

function rewriteGuardWireQitem(rawGuard: unknown, replaceTokens: ReadonlySet<string>, rootQitemId: string): unknown {
  if (!rawGuard || typeof rawGuard !== "object" || Array.isArray(rawGuard)) return rawGuard;
  const rec = rawGuard as Record<string, unknown>;
  const out: Record<string, unknown> = { ...rec };
  if (typeof out["qitem_id"] === "string" && replaceTokens.has(out["qitem_id"])) {
    out["qitem_id"] = rootQitemId;
  }
  if (Array.isArray(out["guards"])) {
    out["guards"] = out["guards"].map((g: unknown) => rewriteGuardWireQitem(g, replaceTokens, rootQitemId));
  }
  if (out["guard"] !== undefined) {
    out["guard"] = rewriteGuardWireQitem(out["guard"], replaceTokens, rootQitemId);
  }
  return out;
}

/** Rewrite `$root` and `sourceQitemId` tokens in the validated wire JSON to the newly minted `rootQitemId`. */
export function bindContinuationWireRoot(wire: unknown, sourceQitemId: string, rootQitemId: string): unknown {
  if (!wire || typeof wire !== "object" || Array.isArray(wire)) return wire;
  const replaceTokens: Set<string> = new Set([CONTINUATION_ROOT_TOKEN, sourceQitemId, rootQitemId]);
  const root = wire as Record<string, unknown>;
  const rawNodes = Array.isArray(root["nodes"]) ? root["nodes"] : [];
  const boundNodes = rawNodes.map((node: unknown) => {
    if (!node || typeof node !== "object" || Array.isArray(node)) return node;
    const n = { ...(node as Record<string, unknown>) };
    if (n["guard"] !== undefined) {
      n["guard"] = rewriteGuardWireQitem(n["guard"], replaceTokens, rootQitemId);
    }
    if (n["action"] && typeof n["action"] === "object" && !Array.isArray(n["action"])) {
      const a = { ...(n["action"] as Record<string, unknown>) };
      if (typeof a["qitem_id"] === "string" && replaceTokens.has(a["qitem_id"])) {
        a["qitem_id"] = rootQitemId;
      }
      n["action"] = a;
    }
    return n;
  });
  return { ...root, nodes: boundNodes };
}

/** Deterministic receipt serialization stored in `edg_node_executions.stdout_tail` for cross-hop `$successor_of` & restart recovery. */
export function serializeStepReceipt(receipt: StepReceipt): string {
  return JSON.stringify(receipt);
}

export function deserializeVerifiedStepReceipt(exec: StoredEdgExecution): StepReceipt | null {
  if (exec.status.kind !== "ok" || !exec.stdoutTail) return null;
  try {
    const raw: unknown = JSON.parse(exec.stdoutTail);
    if (!raw || typeof raw !== "object") return null;
    const parsed = raw as StepReceipt;
    if (parsed.stepId !== exec.nodeId) return null;
    if (canonicalHash(parsed) !== exec.receiptHash) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function extractWatchedQitemIds(rootQitemId: string | null, executions: readonly StoredEdgExecution[]): Set<string> {
  const watched: Set<string> = new Set();
  const rootTarget = parseRootWatchTarget(rootQitemId);
  if (rootTarget) watched.add(rootTarget.qitemId);
  for (const exec of executions) {
    const receipt = deserializeVerifiedStepReceipt(exec);
    if (receipt?.outcome.kind === "action_completed" && receipt.outcome.successorQitemId) {
      watched.add(receipt.outcome.successorQitemId);
    }
  }
  return watched;
}

/**
 * Derive all currently active remote `(hostId, qitemId)` watches for one continuation graph:
 * returns ONLY remote targets that have at least one ready unfinished step triggered by them
 * (and returns empty when a step is already running or the graph is inactive).
 */
export function listActiveRemoteWatchesForGraph(
  graph: StoredEdgGraph,
  executions: readonly StoredEdgExecution[],
): readonly RemoteWatchTarget[] {
  if (graph.status.kind !== "active") return [];
  const rootTarget = parseRootWatchTarget(graph.rootQitemId);
  if (!rootTarget) return [];
  if (executions.some((e) => e.status.kind === "running")) return [];

  let wire: unknown;
  try {
    wire = JSON.parse(graph.specJson) as unknown;
  } catch {
    return [];
  }
  const validated = validateContinuationGraph(wire);
  if (!validated.ok) return [];
  const spec = validated.spec;

  const rigSteps = spec.steps.filter((s): s is RigActionStep => s.kind === "rig_action");
  const stepsById: Map<StepId, RigActionStep> = new Map(rigSteps.map((s) => [s.id, s]));
  const receiptsByStep: Map<StepId, StepReceipt> = new Map();
  const doneSteps: Set<StepId> = new Set();
  const finishedSteps: Set<StepId> = new Set();
  const remoteHostByQitem: Map<string, { readonly hostId: string; readonly startedAt: TimeText }> = new Map();

  if (rootTarget.remoteHostId !== null) {
    remoteHostByQitem.set(rootTarget.qitemId, { hostId: rootTarget.remoteHostId, startedAt: graph.createdAt });
  }

  for (const exec of executions) {
    finishedSteps.add(exec.nodeId as StepId);
    if (exec.status.kind === "ok") {
      const receipt = deserializeVerifiedStepReceipt(exec);
      if (receipt) {
        receiptsByStep.set(exec.nodeId as StepId, receipt);
        doneSteps.add(exec.nodeId as StepId);
        if (receipt.outcome.kind === "action_completed" && receipt.outcome.successorQitemId) {
          const producer = stepsById.get(exec.nodeId as StepId);
          if (producer?.action.verb === "queue.handoff" && producer.action.host !== undefined) {
            remoteHostByQitem.set(receipt.outcome.successorQitemId, {
              hostId: producer.action.host,
              startedAt: exec.finishedAt ?? graph.createdAt,
            });
          }
        }
      }
    }
  }

  if (remoteHostByQitem.size === 0) return [];
  const readySteps = rigSteps.filter((s) => !finishedSteps.has(s.id) && s.dependsOn.every((dep) => doneSteps.has(dep)));
  if (readySteps.length === 0) return [];

  const watches: RemoteWatchTarget[] = [];
  for (const [qid, meta] of remoteHostByQitem.entries()) {
    if (readySteps.some((step) => stepIsTriggeredBy(step, qid, rootTarget.qitemId, receiptsByStep))) {
      watches.push({
        graphId: graph.graphId,
        qitemId: qid as QitemId,
        hostId: meta.hostId,
        graphCreatedAt: graph.createdAt,
        watchStartedAt: meta.startedAt,
        ownerSession: graph.ownerSession,
      });
    }
  }
  return watches;
}

function stepIsTriggeredBy(
  step: RigActionStep,
  closedQitemId: string,
  rootQitemId: string,
  receiptsByStep: ReadonlyMap<StepId, StepReceipt>,
): boolean {
  const guardTargets = guardQueueTargets(step.guard);
  if (guardTargets.length > 0) {
    for (const t of guardTargets) {
      const resolved = resolveQueueItemTarget(t, (sid) => receiptsByStep.get(sid));
      if (resolved === closedQitemId) return true;
    }
    return false;
  }
  // Guard has no explicit queue target (e.g., `always`): trigger when root or a direct dependency's minted successor closed.
  if (step.dependsOn.length === 0 && closedQitemId === rootQitemId) return true;
  for (const dep of step.dependsOn) {
    const r = receiptsByStep.get(dep);
    if (r?.outcome.kind === "action_completed" && r.outcome.successorQitemId === closedQitemId) return true;
  }
  const actTarget = actionTargetOf(step);
  if (actTarget) {
    const resolved = resolveQueueItemTarget(actTarget, (sid) => receiptsByStep.get(sid));
    if (resolved === closedQitemId) return true;
  }
  return false;
}

function stepTargetsOnlyQitem(
  step: RigActionStep,
  targetQitemId: string,
  receiptsByStep: ReadonlyMap<StepId, StepReceipt>,
): boolean {
  const guardTargets = guardQueueTargets(step.guard);
  if (guardTargets.length === 0) return false;
  return guardTargets.every((t) => {
    const resolved = resolveQueueItemTarget(t, (sid) => receiptsByStep.get(sid));
    return resolved === targetQitemId;
  });
}

function resolvedActionQitemId(action: ResolvedRigAction): string | null {
  switch (action.verb) {
    case "queue.handoff":
    case "queue.close":
    case "workflow.project":
      return action.qitemId;
    case "seat.send":
      return null;
  }
}

/** Pure transition decision for one active continuation graph when `closedQitemId` closes. */
export function decideContinuationTransition(input: {
  readonly graph: StoredEdgGraph;
  readonly executions: readonly StoredEdgExecution[];
  readonly closedQitemId: QitemId;
  readonly receiptOf: (qitemId: string) => QueueReceiptObservation | undefined;
}): ContinuationDecision {
  const { graph, executions, closedQitemId, receiptOf } = input;
  const rootTarget = parseRootWatchTarget(graph.rootQitemId);
  if (graph.status.kind !== "active" || !rootTarget) return { kind: "ignore" };

  let wire: unknown;
  try {
    wire = JSON.parse(graph.specJson) as unknown;
  } catch {
    return { kind: "fallback", reason: "corrupt_spec", detail: `Stored continuation ${graph.graphId} has unreadable spec_json.` };
  }
  const validated = validateContinuationGraph(wire);
  if (!validated.ok) {
    return { kind: "fallback", reason: "corrupt_spec", detail: `Stored continuation ${graph.graphId} failed validation.` };
  }
  const spec = validated.spec;

  // Fail closed if any step is currently in-flight (another worker holds the single-fire claim).
  if (executions.some((e) => e.status.kind === "running")) {
    return { kind: "ignore" };
  }

  const receiptsByStep: Map<StepId, StepReceipt> = new Map();
  const doneSteps: Set<StepId> = new Set();
  const finishedSteps: Set<StepId> = new Set();
  for (const exec of executions) {
    finishedSteps.add(exec.nodeId as StepId);
    if (exec.status.kind === "ok") {
      const receipt = deserializeVerifiedStepReceipt(exec);
      if (receipt) {
        receiptsByStep.set(exec.nodeId as StepId, receipt);
        doneSteps.add(exec.nodeId as StepId);
      }
    }
  }

  const watchedQitemIds = extractWatchedQitemIds(graph.rootQitemId, executions);
  if (!watchedQitemIds.has(closedQitemId)) {
    return { kind: "ignore" };
  }

  const rigSteps = spec.steps.filter((s): s is RigActionStep => s.kind === "rig_action");
  const pendingSteps = rigSteps.filter((s) => !finishedSteps.has(s.id));
  if (pendingSteps.length === 0) {
    return { kind: "complete_graph" };
  }

  const readySteps = pendingSteps.filter((s) => s.dependsOn.every((dep) => doneSteps.has(dep)));
  const triggeredReady = readySteps.filter((s) => stepIsTriggeredBy(s, closedQitemId, rootTarget.qitemId, receiptsByStep));
  if (triggeredReady.length === 0) {
    return { kind: "ignore" };
  }

  const eligible: RigActionStep[] = [];
  const ineligible: RigActionStep[] = [];
  for (const step of triggeredReady) {
    // Confine guard queue-receipt observation strictly to watchedQitemIds (INV-CONT-WATCHED-SCOPE).
    const guardView: GuardView = {
      receiptOf: (sid) => receiptsByStep.get(sid),
      dependencies: step.dependsOn,
      queueReceiptOf: (qid) => (watchedQitemIds.has(qid) ? receiptOf(qid) : undefined),
    };
    if (evaluateGuard(step.guard, guardView)) {
      eligible.push(step);
    } else {
      ineligible.push(step);
    }
  }

  if (eligible.length === 0) {
    const obs = receiptOf(closedQitemId);
    const stateDesc = obs ? `state=${obs.state}${obs.acceptanceVerdict ? `, verdict=${obs.acceptanceVerdict}` : ""}` : "unobserved";
    return {
      kind: "fallback",
      reason: "guard_miss",
      detail: `aborted_fallback (guard_miss): watched qitem ${closedQitemId} closed (${stateDesc}); none of [${triggeredReady.map((s) => s.id).join(", ")}] matched.`,
    };
  }

  if (eligible.length > 1) {
    return {
      kind: "fallback",
      reason: "multiple_eligible_conflict",
      detail: `aborted_fallback (multiple_eligible_conflict): watched qitem ${closedQitemId} matched >1 eligible continuation steps [${eligible.map((s) => s.id).join(", ")}] under conflict_policy=${spec.conflictPolicy}.`,
    };
  }

  const chosen = eligible[0];
  if (chosen === undefined) {
    throw new Error("Expected single eligible continuation step");
  }
  const resolved = resolveRigAction(chosen.action, (sid) => receiptsByStep.get(sid));
  if (!resolved.ok) {
    return {
      kind: "fallback",
      reason: "unresolved_successor",
      detail: `aborted_fallback (unresolved_successor): step "${chosen.id}" references $successor_of:${resolved.missingStep} without a recorded successor qitem.`,
    };
  }

  const targetQitemId = resolvedActionQitemId(resolved.action);
  if (targetQitemId !== null && !watchedQitemIds.has(targetQitemId)) {
    return {
      kind: "fallback",
      reason: "unwatched_qitem_refused",
      detail: `aborted_fallback (unwatched_qitem_refused): step "${chosen.id}" attempted to act on unwatched qitem "${targetQitemId}".`,
    };
  }

  const predecessorReceipts = chosen.dependsOn
    .map((dep) => receiptsByStep.get(dep))
    .filter((r): r is StepReceipt => r !== undefined);

  // Untaken sibling branches that watched ONLY this already-closed qitem are marked skipped,
  // PLUS the transitive closure of pending downstream dependents reachable only through skipped/non-ok steps (verify-qa F1).
  const nonOkFinished: Set<StepId> = new Set();
  for (const sid of finishedSteps) {
    if (!doneSteps.has(sid)) nonOkFinished.add(sid);
  }
  const untakenSiblingSet: Set<StepId> = new Set(
    ineligible
      .filter((s) => stepTargetsOnlyQitem(s, closedQitemId, receiptsByStep))
      .map((s) => s.id),
  );
  const unreachableDeps: Set<StepId> = new Set([...nonOkFinished, ...untakenSiblingSet]);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const s of pendingSteps) {
      if (s.id === chosen.id || untakenSiblingSet.has(s.id)) continue;
      if (s.dependsOn.some((dep) => unreachableDeps.has(dep))) {
        untakenSiblingSet.add(s.id);
        unreachableDeps.add(s.id);
        expanded = true;
      }
    }
  }
  const untakenSiblingSteps: StepId[] = [...untakenSiblingSet];

  const newlyFinished: Set<StepId> = new Set([chosen.id, ...untakenSiblingSteps]);
  const remainingPending = pendingSteps.filter((s) => !newlyFinished.has(s.id));

  return {
    kind: "fire",
    step: chosen,
    resolvedAction: resolved.action,
    predecessorReceipts,
    untakenSiblingSteps,
    willCompleteGraph: remainingPending.length === 0,
  };
}

/** Build the factual `seat_wakeup` CCS certificate for one executed continuation step. */
export function buildContinuationCertificate(input: {
  readonly graphId: string;
  readonly graphHash: string;
  readonly step: RigActionStep;
  readonly resolvedAction: ResolvedRigAction;
  readonly receipt: StepReceipt;
  readonly predecessorReceipts: readonly StepReceipt[];
  readonly now: Instant;
}): StoredEdgCertificate {
  const cert = certificateFor({
    graphId: input.graphId as GraphId,
    graphHash: input.graphHash,
    step: input.step,
    resolvedAction: input.resolvedAction,
    attempt: 1,
    receipt: input.receipt,
    predecessorReceipts: input.predecessorReceipts,
    bypassedBoundary: "seat_wakeup",
    selectorKind: "deterministic",
    createdAt: input.now,
  });
  return storedEdgCertificateOf(cert);
}

export function formatContinuationRefusals(refusals: readonly EdgRefusal[]): string {
  return refusals.map((r) => `${r.at}: ${r.message} [${r.code}]`).join("; ");
}

export interface EdgContinuationServiceOpts<TItem = unknown> {
  readonly committer: EdgContinuationCommitter<TItem>;
  readonly mintGraphId: () => string;
  readonly clock: Clock;
  readonly onError?: ((context: string, err: unknown) => void) | undefined;
}

/** Pure domain service coordinating local `--on-receipt` continuation attachment, single-fire evaluation, and boot reconciliation. */
export class EdgContinuationService<TItem = unknown> {
  private readonly committer: EdgContinuationCommitter<TItem>;
  private readonly mintGraphId: () => string;
  private readonly clock: Clock;
  private readonly onError: (context: string, err: unknown) => void;

  constructor(opts: EdgContinuationServiceOpts<TItem>) {
    this.committer = opts.committer;
    this.mintGraphId = opts.mintGraphId;
    this.clock = opts.clock;
    this.onError =
      opts.onError ??
      ((context, err) => {
        console.error(`[edg-continuation] ${context}: ${err instanceof Error ? err.message : String(err)}`);
      });
  }

  /** Validate `onReceipt` fail-closed (rig_action-only + watched-scope) and atomically attach to a local handoff. */
  handoffWithContinuation(input: ContinuationHandoffPayload): ContinuationHandoffOutcome<TItem> {
    const checked = validateContinuationGraph(input.onReceipt);
    if (!checked.ok) {
      throw new EdgContinuationError(
        "continuation_invalid",
        `Invalid --on-receipt continuation graph: ${formatContinuationRefusals(checked.refusals)}`,
        { refusals: checked.refusals },
      );
    }

    const allowedAtAttach: Set<string> = new Set([CONTINUATION_ROOT_TOKEN, input.qitemId]);
    const scopeCheck = validateContinuationWatchedScope(checked.spec, allowedAtAttach);
    if (!scopeCheck.ok) {
      throw new EdgContinuationError(
        "continuation_unwatched_qitem",
        `Continuation graph references unwatched qitem(s): ${scopeCheck.unwatched.join(", ")}. Root steps may only target "$root" or the handed-off qitem "${input.qitemId}", and downstream steps may use "$successor_of:<node_id>".`,
        { unwatched: scopeCheck.unwatched, sourceQitemId: input.qitemId },
      );
    }

    const { onReceipt, ...handoff } = input;
    return this.committer.commitHandoffWithContinuation({
      handoff,
      bindGraph: (rootQitemId) => {
        const boundWire = bindContinuationWireRoot(onReceipt, input.qitemId, rootQitemId);
        const boundChecked = validateContinuationGraph(boundWire);
        if (!boundChecked.ok) {
          throw new EdgContinuationError(
            "continuation_invalid",
            `Bound continuation failed validation: ${formatContinuationRefusals(boundChecked.refusals)}`,
            { refusals: boundChecked.refusals },
          );
        }
        const boundScope = validateContinuationWatchedScope(boundChecked.spec, new Set([rootQitemId]));
        if (!boundScope.ok) {
          throw new EdgContinuationError(
            "continuation_unwatched_qitem",
            `Bound continuation references unwatched qitem(s): ${boundScope.unwatched.join(", ")}`,
            { unwatched: boundScope.unwatched },
          );
        }
        return {
          graphId: this.mintGraphId(),
          graphHash: boundChecked.spec.graphHash,
          specJson: JSON.stringify(boundWire),
        };
      },
    });
  }

  /**
   * Pre-forward validation & deterministic binding for a cross-host `--on-receipt` handoff (INV-CROSSHOST-ID-DETERMINISM).
   * Runs strictly BEFORE forwarding `POST /api/queue/create` to the far daemon so invalid graphs or tampered re-drives
   * fail closed with zero remote side effects.
   */
  prepareCrossHostContinuation(input: {
    readonly sourceQitemId: QitemId;
    readonly toSession: string;
    readonly hostId: string;
    readonly onReceipt: unknown;
  }): PreparedCrossHostContinuation {
    const checked = validateContinuationGraph(input.onReceipt);
    if (!checked.ok) {
      throw new EdgContinuationError(
        "continuation_invalid",
        `Invalid --on-receipt continuation graph: ${formatContinuationRefusals(checked.refusals)}`,
        { refusals: checked.refusals },
      );
    }
    const scopeCheck = validateContinuationWatchedScope(
      checked.spec,
      new Set([CONTINUATION_ROOT_TOKEN, input.sourceQitemId]),
    );
    if (!scopeCheck.ok) {
      throw new EdgContinuationError(
        "continuation_unwatched_qitem",
        `Continuation graph references unwatched qitem(s): ${scopeCheck.unwatched.join(", ")}. Root steps may only target "$root" or the handed-off qitem "${input.sourceQitemId}", and downstream steps may use "$successor_of:<node_id>".`,
        { unwatched: scopeCheck.unwatched, sourceQitemId: input.sourceQitemId },
      );
    }

    const successorId = deriveCrossHostSuccessorId(input.sourceQitemId, input.toSession, input.hostId);
    const boundWire = bindContinuationWireRoot(input.onReceipt, input.sourceQitemId, successorId);
    const boundChecked = validateContinuationGraph(boundWire);
    if (!boundChecked.ok) {
      throw new EdgContinuationError(
        "continuation_invalid",
        `Bound cross-host continuation failed validation: ${formatContinuationRefusals(boundChecked.refusals)}`,
        { refusals: boundChecked.refusals },
      );
    }
    const boundScope = validateContinuationWatchedScope(boundChecked.spec, new Set([successorId]));
    if (!boundScope.ok) {
      throw new EdgContinuationError(
        "continuation_unwatched_qitem",
        `Bound cross-host continuation references unwatched qitem(s): ${boundScope.unwatched.join(", ")}`,
        { unwatched: boundScope.unwatched },
      );
    }

    const graphId = crossHostContinuationGraphIdOf(successorId);
    const existing = this.committer.getGraphById(graphId);
    if (existing !== null && existing.graphHash !== boundChecked.spec.graphHash) {
      throw new EdgContinuationError(
        "continuation_redrive_conflict",
        `Cross-host continuation ${graphId} already exists with graph_hash=${existing.graphHash}; refusing mismatched re-drive graph_hash=${boundChecked.spec.graphHash}.`,
        { graphId, existingGraphHash: existing.graphHash, attemptedGraphHash: boundChecked.spec.graphHash },
      );
    }

    return {
      graphId,
      graphHash: boundChecked.spec.graphHash,
      successorId,
      hostId: input.hostId,
      rootTarget: formatCrossHostRootTarget(successorId, input.hostId),
      specJson: JSON.stringify(boundWire),
    };
  }

  /**
   * Composite cross-host `--on-receipt` handoff use case (EDG P3e, Q-c order):
   *   1. Validate continuation graph, scope, and pre-forward re-drive hash conflict (0 remote writes on failure).
   *   2. Plan local source handoff and surface pre-forward close conflicts (0 remote writes on conflict).
   *   3. Create remote successor via caller's transport (`createSuccessor`), verifying echoed `qitemId === prepared.successorId`.
   *   4. On indeterminate outcome (or mismatched echo), keep local source open and durably wake the author.
   *   5. On verified success, atomically close local source + attach active origin-side continuation in ONE SQLite transaction.
   */
  async handoffAcrossHostsWithContinuation<TRawFailure = unknown>(
    input: {
      readonly qitemId: QitemId;
      readonly fromSession: string;
      readonly toSession: string;
      readonly hostId: string;
      readonly terminalState: "handed-off" | "done";
      readonly transitionNote?: string | undefined;
      readonly overrides: {
        readonly body?: string | undefined;
        readonly priority?: ContinuationQueuePriority | undefined;
        readonly tier?: string | undefined;
        readonly tags?: string[] | undefined;
        readonly targetRepo?: string | undefined;
      };
      readonly onReceipt: unknown;
    },
    createSuccessor: (planned: {
      readonly successorId: QitemId;
      readonly fields: {
        readonly body: string;
        readonly priority: ContinuationQueuePriority;
        readonly tier: string | null;
        readonly tags: string[] | null;
        readonly chainOfRecord: string[];
        readonly targetRepo: string | null;
      };
    }) => Promise<CrossHostSuccessorCreateResult<TRawFailure>>,
  ): Promise<CrossHostHandoffWithContinuationResult<TItem, TRawFailure>> {
    const prepared = this.prepareCrossHostContinuation({
      sourceQitemId: input.qitemId,
      toSession: input.toSession,
      hostId: input.hostId,
      onReceipt: input.onReceipt,
    });
    const planned = this.committer.planCrossHostHandoffSource({
      qitemId: input.qitemId,
      toSession: input.toSession,
      hostId: input.hostId,
      overrides: input.overrides,
    });
    if (planned.kind === "not_found") return { kind: "not_found" };
    if (planned.kind === "conflict") {
      return {
        kind: "conflict",
        existingClosureTarget: planned.existingClosureTarget,
        attemptedClosureTarget: planned.attemptedClosureTarget,
      };
    }

    const fwd = await createSuccessor({
      successorId: planned.successorId,
      fields: planned.successor,
    });
    if (!fwd.ok) {
      if (fwd.indeterminate === true) {
        const { fallbackWakeQitemId } = this.recordIndeterminateCrossHostWake({
          sourceQitemId: input.qitemId,
          fromSession: input.fromSession,
          toSession: input.toSession,
          hostId: input.hostId,
          successorId: prepared.successorId,
          detail: fwd.detail,
        });
        return {
          kind: "indeterminate",
          failureClass: fwd.failureClass,
          detail: fwd.detail,
          ...(fwd.remoteStatus !== undefined ? { remoteStatus: fwd.remoteStatus } : {}),
          fallbackWakeQitemId,
        };
      }
      return {
        kind: "remote_failed",
        failureClass: fwd.failureClass,
        detail: fwd.detail,
        ...(fwd.remoteStatus !== undefined ? { remoteStatus: fwd.remoteStatus } : {}),
        ...(fwd.rawFailure !== undefined ? { rawFailure: fwd.rawFailure } : {}),
      };
    }

    // Fail closed if the remote daemon's create reply omits or spoofs the deterministic successor qitemId.
    const createdRec =
      fwd.payload && typeof fwd.payload === "object" && !Array.isArray(fwd.payload)
        ? (fwd.payload as Record<string, unknown>)
        : null;
    if (createdRec?.["qitemId"] !== prepared.successorId) {
      const detail = `remote create echoed mismatched qitemId (expected ${prepared.successorId}, got ${String(createdRec?.["qitemId"])})`;
      const { fallbackWakeQitemId } = this.recordIndeterminateCrossHostWake({
        sourceQitemId: input.qitemId,
        fromSession: input.fromSession,
        toSession: input.toSession,
        hostId: input.hostId,
        successorId: prepared.successorId,
        detail,
      });
      return {
        kind: "indeterminate",
        failureClass: "unexpected-response",
        detail,
        fallbackWakeQitemId,
      };
    }

    const committed = this.commitCrossHostHandoffWithContinuation({
      qitemId: input.qitemId,
      fromSession: input.fromSession,
      toSession: input.toSession,
      terminalState: input.terminalState,
      transitionNote: input.transitionNote,
      prepared,
    });
    return {
      kind: "ok",
      closed: committed.closed,
      created: fwd.payload,
      continuation: committed.continuation,
    };
  }

  /** Atomically close the local source item and attach (or idempotently absorb) the prepared cross-host continuation. */
  commitCrossHostHandoffWithContinuation(input: {
    readonly qitemId: QitemId;
    readonly fromSession: string;
    readonly toSession: string;
    readonly terminalState: "handed-off" | "done";
    readonly transitionNote?: string | undefined;
    readonly prepared: PreparedCrossHostContinuation;
  }): CrossHostHandoffCommitOutcome<TItem> {
    return this.committer.commitCrossHostHandoffWithContinuation(input);
  }

  /** Durably wake the author when a cross-host `--on-receipt` handoff ends with `outcome: "indeterminate"`. */
  recordIndeterminateCrossHostWake(input: {
    readonly sourceQitemId: QitemId;
    readonly fromSession: string;
    readonly toSession: string;
    readonly hostId: string;
    readonly successorId: QitemId;
    readonly detail: string;
  }): { readonly fallbackWakeQitemId: QitemId } {
    const plan = buildIndeterminateCrossHostWakePlan(input);
    const created = this.committer.commitDurableFallbackWake(plan);
    return { fallbackWakeQitemId: created.qitemId };
  }

  /** List all active remote `(hostId, qitemId)` watches across active origin-side continuations. */
  listActiveRemoteWatches(): readonly RemoteWatchTarget[] {
    const active = this.committer.listActiveContinuations();
    const out: RemoteWatchTarget[] = [];
    for (const graph of active) {
      const executions = this.committer.listGraphExecutions(graph.graphId);
      out.push(...listActiveRemoteWatchesForGraph(graph, executions));
    }
    return out;
  }

  /** Atomically transition an active continuation to `aborted_fallback` and durably wake its author. */
  abortContinuationWithFallback(graphId: string, reason: string, detail: string): boolean {
    return this.committer.abortContinuationWithFallbackInTransaction(graphId, reason, detail);
  }

  private async finishAsyncClaim(graph: StoredEdgGraph, claim: ClaimedAsyncStep): Promise<void> {
    const startedText = timeTextOf(claim.startedAt);
    try {
      const execResult = await this.committer.executeAsyncRigAction(claim);
      const finishedAt = this.clock.now();
      const finishedText = timeTextOf(finishedAt);
      if (!execResult.ok) {
        const reason = "action_failed";
        const detail = `aborted_fallback (${reason}): continuation step "${claim.step.id}" (${claim.resolvedAction.verb}) failed: ${execResult.detail}`;
        this.committer.commitAsyncStepFailureWithFallback({
          claim,
          failedExecution: buildFailedStepExecution({
            executionId: claim.executionId,
            graphId: claim.graphId,
            stepId: claim.step.id,
            reason,
            detail,
            startedAt: startedText,
            finishedAt: finishedText,
          }),
          fallbackWakePlan: buildFallbackWakePlan(graph, reason, detail),
          finishedAt,
          reason,
        });
        return;
      }
      const receipt = buildActionStepReceipt(claim.step.id, execResult.successorQitemId);
      const certificate = buildContinuationCertificate({
        graphId: claim.graphId,
        graphHash: claim.graphHash,
        step: claim.step,
        resolvedAction: claim.resolvedAction,
        receipt,
        predecessorReceipts: claim.predecessorReceipts,
        now: finishedAt,
      });
      this.committer.commitAsyncStepSuccess({
        claim,
        completedExecution: buildCompletedStepExecution({
          graphId: claim.graphId,
          stepId: claim.step.id,
          receipt,
          startedAt: startedText,
          finishedAt: finishedText,
        }),
        skippedSiblings: buildSkippedSiblingExecutions(claim.graphId, claim.untakenSiblingSteps, finishedText),
        certificate,
        ...(execResult.closeLocalSource ? { closeLocalSource: execResult.closeLocalSource } : {}),
        finishedAt,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const finishedAt = this.clock.now();
      const finishedText = timeTextOf(finishedAt);
      const reason = "action_failed";
      const detail = `aborted_fallback (${reason}): continuation step "${claim.step.id}" threw: ${msg}`;
      this.committer.commitAsyncStepFailureWithFallback({
        claim,
        failedExecution: buildFailedStepExecution({
          executionId: claim.executionId,
          graphId: claim.graphId,
          stepId: claim.step.id,
          reason,
          detail,
          startedAt: startedText,
          finishedAt: finishedText,
        }),
        fallbackWakePlan: buildFallbackWakePlan(graph, reason, detail),
        finishedAt,
        reason,
      });
    }
  }

  /** Evaluate one active cross-host continuation when origin polling observes a verified closed remote receipt. */
  async onRemoteQueueItemClosed(input: {
    readonly graphId: string;
    readonly qitemId: QitemId;
    readonly hostId: string;
    readonly observation: QueueReceiptObservation;
    readonly snapshot: ContinuationQueueItemSnapshot;
  }): Promise<void> {
    const graph = this.committer.getGraphById(input.graphId);
    if (graph?.status.kind !== "active") return;
    let outcome: EvaluateAndClaimOutcome;
    try {
      outcome = this.committer.evaluateAndClaimInTransaction(
        input.graphId,
        input.qitemId,
        ({ graph: currentGraph, executions, receiptOf }) =>
          decideContinuationTransition({
            graph: currentGraph,
            executions,
            closedQitemId: input.qitemId,
            receiptOf,
          }),
        buildContinuationCertificate,
        {
          qitemId: input.qitemId,
          hostId: input.hostId,
          observation: input.observation,
          snapshot: input.snapshot,
        },
      );
    } catch (err) {
      this.onError(`onRemoteQueueItemClosed(${input.graphId}, ${input.qitemId}@${input.hostId})`, err);
      return;
    }
    if (outcome.kind !== "claimed_async") return;
    await this.finishAsyncClaim(graph, outcome.claim);
  }

  /** Idempotently evaluate all active local continuations watching `closedQitemId`. */
  async onQueueItemClosed(closedQitemId: QitemId): Promise<void> {
    const activeGraphs = this.committer.listActiveContinuations();
    for (const graph of activeGraphs) {
      let outcome: EvaluateAndClaimOutcome;
      try {
        outcome = this.committer.evaluateAndClaimInTransaction(
          graph.graphId,
          closedQitemId,
          ({ graph: currentGraph, executions, receiptOf }) =>
            decideContinuationTransition({ graph: currentGraph, executions, closedQitemId, receiptOf }),
          buildContinuationCertificate,
        );
      } catch (err) {
        // Record the fault explicitly (never silently drop) while isolating sibling continuations.
        this.onError(`onQueueItemClosed(${graph.graphId}, ${closedQitemId})`, err);
        continue;
      }
      if (outcome.kind !== "claimed_async") continue;
      await this.finishAsyncClaim(graph, outcome.claim);
    }
  }

  /**
   * Boot-time reconciliation (run BEFORE `subscribeToEventBus` so no live event races recovery):
   *   1. Transition any pre-crash orphaned `"running"` async step claim into `"failed"` + `aborted_fallback` + durable author wake.
   *   2. Replay any remaining active continuation whose watched qitem closed while the daemon was down.
   */
  async reconcileActiveContinuations(): Promise<void> {
    const initialActive = this.committer.listActiveContinuations();
    for (const graph of initialActive) {
      try {
        this.committer.recoverInterruptedClaimsInTransaction(graph.graphId, planInterruptedClaimRecovery);
      } catch (err) {
        this.onError(`reconcileActiveContinuations.recover(${graph.graphId})`, err);
      }
    }

    const activeAfterRecovery = this.committer.listActiveContinuations();
    const seen: Set<string> = new Set();
    for (const graph of activeAfterRecovery) {
      let candidates: readonly QitemId[];
      try {
        candidates = this.committer.listWatchedQitemIds(graph);
      } catch (err) {
        this.onError(`reconcileActiveContinuations.listWatched(${graph.graphId})`, err);
        continue;
      }
      for (const candidate of candidates) {
        if (seen.has(candidate)) continue;
        const state = this.committer.readQueueItemState(candidate);
        if (state !== null && isClosedState(state)) {
          seen.add(candidate);
          await this.onQueueItemClosed(candidate);
        }
      }
    }
  }

  /** Subscribe to post-commit queue closure events via the EventBus without coupling QueueRepository to EDG. */
  subscribeToEventBus(eventBus: { subscribe(cb: (event: PersistedEvent) => void): () => void }): () => void {
    return eventBus.subscribe((event) => {
      if (event.type === "queue.updated" && isClosedState(event.toState)) {
        queueMicrotask(() => {
          void this.onQueueItemClosed(event.qitemId).catch((err: unknown) => {
            this.onError(`subscribeToEventBus(queue.updated:${event.qitemId})`, err);
          });
        });
      } else if (event.type === "queue.handed_off") {
        queueMicrotask(() => {
          void this.onQueueItemClosed(event.qitemId).catch((err: unknown) => {
            this.onError(`subscribeToEventBus(queue.handed_off:${event.qitemId})`, err);
          });
        });
      }
    });
  }
}

export { timeTextOf };
