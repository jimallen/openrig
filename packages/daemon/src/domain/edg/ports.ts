// The EDG context's published contract (workspaces-q0ygw.1.1, workspaces-q0ygw.3.1): the outbound ports its runner needs from the world,
// in the context's own words, and the names another package may import (through @openrig/daemon/edg). Phase 1's adapters live in the CLI;
// Phase 3 adds daemon adapters for the same ports plus RigActionExecutor. Nothing here does I/O.
import type { Instant } from "../time-values.js";
import type { SelectorContext } from "./edg-receipt-cap.js";
import type { GraphId, ResolvedRigAction, StepId, StepOutcome } from "./edg-types.js";
import type { GraphRun } from "./edg-run.js";

/** A working directory the WorkingDirectory port has confined (realpath inside the invocation directory). Minted only by the port. */
export type ConfinedCwd = string & { readonly __edgConfinedCwd: unique symbol };

/** Where a step's full output goes. Handed out by the GraphStore, inside the run's own folder only. */
export interface SpillTarget {
  readonly stdoutPath: string;
  readonly stderrPath: string;
}

/** One step to run: literal argv (no shell), a confined cwd, the environment rule (CoS ruling Q4), a hard timeout, the tail bound. */
export interface StepExecution {
  readonly argv: readonly string[];
  readonly cwd: ConfinedCwd;
  readonly env: { readonly kind: "inherit" } | { readonly kind: "allowlist"; readonly names: readonly string[] };
  readonly timeoutMs: number;
  readonly tailBytes: number;
}

/** What running one step observably did. The full streams are in the spill files; the tails are their last `tailBytes`. */
export interface StepObservation {
  readonly outcome: StepOutcome;
  readonly stdoutTail: string;
  readonly stderrTail: string;
  readonly stdoutComplete: boolean;
  readonly stderrComplete: boolean;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly startedAt: Instant;
  readonly finishedAt: Instant;
  /** Set only when the step was still running at the run's interruption and was stopped for it: the signal. What the step did then (its
   *  outcome, a clean exit included) is not its result, so the run keeps no receipt of it (INV-INTERRUPTED-NO-RECEIPT). */
  readonly interruptedBy?: string;
}

/** The run's interruption (workspaces-wp0fx): a signal that asks the whole run to stop. Once it is there it never changes. */
export interface RunInterruption {
  /** The signal's name (SIGINT, SIGTERM, ...), or null while nothing has asked the run to stop. */
  interruptedBy(): string | null;
}

/** Runs one exec step. Never throws for anything the step did: a missing program is an outcome (spawn_failed), so is a timeout. */
export interface StepExecutor {
  execute(step: StepExecution, spill: SpillTarget): Promise<StepObservation>;
}

/** Context passed to a RigActionExecutor when dispatching one resolved literal rig_action step. */
export interface RigActionContext {
  readonly graphId: GraphId;
  readonly stepId: StepId;
  readonly attempt: number;
  readonly timeoutMs: number;
}

/** What executing one rig_action step observably produced. */
export interface RigActionObservation {
  readonly outcome:
    | { readonly kind: "action_completed"; readonly successorQitemId?: string }
    | { readonly kind: "action_failed"; readonly reason: string };
  readonly startedAt: Instant;
  readonly finishedAt: Instant;
}

/** Outbound port executing one resolved Phase 3 rig_action step (queue.handoff, queue.close, workflow.project, seat.send). */
export interface RigActionExecutor {
  executeAction(action: ResolvedRigAction, context: RigActionContext): Promise<RigActionObservation>;
}

/** The seat guard's verdict on one exec step's argv (workspaces-q0ygw.6). `refused` carries the guard's own reason. */
export type SeatGuardVerdict = { readonly kind: "allowed" } | { readonly kind: "refused"; readonly reason: string };

/** Where the step would run, as the guard's PreToolUse event carries it (workspaces-vqugr: bash-guard's rm-shared reads `cwd`). */
export interface SeatGuardContext {
  /** The step's confined working directory, or null when it has none the caller could confine (that step is refused later). */
  readonly cwd: string | null;
}

/**
 * Outbound port: would the seat's installed guard refuse this argv if the seat typed it as a direct Bash command? A graph exec step
 * must be held to the same rules as the seat that writes it (the guard sees only `rig graph run …`, never a step's argv). An
 * implementation that cannot reach its guard refuses. The guard a composition root installs never answers `allowed` without having
 * asked a guard; an optional guard that is not configured may allow, and is installed only composed beside one that always asks
 * (workspaces-vqugr: the PreToolUse guard beside the rig-body guard). Asynchronous because
 * an implementation may run a guard process (workspaces-vqugr), which must not block the daemon.
 */
export interface SeatGuard {
  verdictOn(argv: readonly string[], context: SeatGuardContext): Promise<SeatGuardVerdict>;
}

/** Every guard must allow; the first refusal is the verdict, and later guards are not asked (workspaces-vqugr). With no guard at all
 *  nothing was asked, so every step is refused. */
export function allSeatGuards(guards: readonly SeatGuard[]): SeatGuard {
  return {
    async verdictOn(argv, context) {
      if (guards.length === 0) return { kind: "refused", reason: "no seat guard is composed; graph exec steps are refused" };
      for (const guard of guards) {
        const verdict = await guard.verdictOn(argv, context);
        if (verdict.kind === "refused") return verdict;
      }
      return { kind: "allowed" };
    },
  };
}

/** Turns a step's relative cwd (or none) into a confined working directory, or says why it cannot. */
export interface WorkingDirectory {
  confine(relative: string | undefined): { readonly ok: true; readonly cwd: ConfinedCwd } | { readonly ok: false; readonly reason: string };
}

/** The run's durable record, as opaque documents: the domain owns their content, the store only keeps them safely. */
export interface GraphStore {
  /** Takes the run's exclusive lock; false when another run of the same graph holds it (INV-SINGLE-WRITER). */
  lock(graphId: GraphId): boolean;
  unlock(graphId: GraphId): void;
  /** The stored document, or null when there is none. */
  read(graphId: GraphId, document: "spec" | "run"): string | null;
  /** Replaces the document whole and atomically. */
  write(graphId: GraphId, document: "spec" | "run", text: string): void;
  /** The spill files for one attempt of one step, inside the run's own folder. */
  spillTarget(graphId: GraphId, step: StepId, attempt: number): SpillTarget;
}

/** Picks one step out of an ambiguous eligible set, or abstains. Phase 1: Jev, only with --allow-jev and --jev-config. */
export interface StepSelector {
  choose(eligible: readonly StepId[], context: SelectorContext): Promise<{ readonly kind: "chose"; readonly step: StepId } | { readonly kind: "abstained"; readonly reason: string }>;
}

// The wall clock is a shared-kernel port (domain/time-values.ts, workspaces-43k2.76 C0); the EDG contract re-exports it unchanged.
export type { Clock } from "../time-values.js";

export interface RunIdSource { mint(): GraphId }

/** Publishes a locally saved attempt without owning or modifying the authoritative local run. */
export interface EdgReporter {
  report(input: { readonly specJson: string; readonly run: GraphRun; readonly reportedAt: Instant }): Promise<void>;
}

export type {
  BypassedBoundary, ConflictPolicy, ContinuationGraphSpec, EdgGuard, EdgQueueCloseState, EdgQueueState, EdgSeatSendUrgency,
  EdgStep, EdgWorkflowExitKind, ExecStep, GraphId, GraphLimits, GraphSpec, GraphSpecBody, GuardScalar, QueueItemTarget,
  QueueReceiptObservation, ResolvedRigAction, RigActionSpec, RigActionStep, RigActionVerb, StepId, StepOutcome, StepReceipt,
  EdgWallPolicyReading,
} from "./edg-types.js";
export {
  BYPASSED_BOUNDARIES, EDG_LIMITS, EDG_WALL_CEILING_MS, EdgWallPolicy, EDG_QUEUE_CLOSE_STATES, EDG_QUEUE_STATES, EDG_SPEC_VERSION, EDG_WORKFLOW_EXIT_KINDS,
  GRAPH_ID_PATTERN, SELF_STEP_ID, STEP_ID_PATTERN, SUCCESSOR_REF_PREFIX,
} from "./edg-types.js";
export {
  validateContinuationGraph, validateGraph, validateGuardedExecGuard,
  type ContinuationGraphValidation, type EdgRefusal, type EdgRefusalCode, type GraphValidation, type GuardValidation,
} from "./edg-validator.js";
export {
  evaluateGuard, guardQueueTargets, lastBytes, resolveQueueItemTarget, resolveRigAction,
  type GuardView, type RigActionResolution,
} from "./edg-guards.js";
export { canonicalHash, canonicalJson } from "./edg-hash.js";
export { EdgRunner, type EdgRunnerPorts, type GuardedStepRefusal, type RunnerRefusal, type RunnerResult } from "./edg-runner.js";
export { fromDocument as runFromDocument, toDocument as runToDocument, type GraphRun, type GraphRunBody, type HaltReason, type RunStatus, type StepRecord, type StepState } from "./edg-run.js";
export { decideNext, type Decision } from "./edg-scheduler.js";
export { receiptPacket, resumeStepOf, selectorContextOf, type SelectorContext, type SelectorStepOutcome, type SelectorStepSummary } from "./edg-receipt-cap.js";
export { actionOf, certificateFor, type CertificateAction, type SubstitutionCertificate } from "./edg-certificate.js";
export {
  fallbackCauseOfStatus,
  storedEdgCertificateOf,
  type EdgGraphStore,
  type ExecutionStatus,
  type GraphScope,
  type GraphStatus,
  type SelectorTokens,
  type StoredEdgCertificate,
  type StoredEdgExecution,
  type StoredEdgGraph,
} from "./edg-graph-store.js";
export type { EdgGraphSnapshot, EdgGraphSnapshotWire, EdgRecordOptions, EdgRecordResult } from "./edg-snapshot.js";
export { FALLBACK_CAUSES, fallbackCauseOfContinuationReason, fallbackCauseOfHalt, isFallbackCause, type FallbackCause } from "./edg-fallback-cause.js";
export {
  GRAPH_SNAPSHOT_MAX_RECORDS,
  GRAPH_SPEC_MAX_BYTES,
  applyEdgSnapshot,
  validateEdgSnapshot,
  type EdgSnapshotValidation,
} from "./edg-snapshot-record.js";
export {
  EDG_CODE_MODE_ORDER, EdgSummaryFilterError, edgCodeModeKindOf, graphNodeCountOf, listEdgGraphs, parseEdgSummaryFilter, parseEdgSummaryQueryEntries, summarizeEdgGraphs,
  type EdgCallCountAvailability, type EdgCodeExecAvailability, type EdgCodeExecCounts, type EdgCodeExecInvocationFact, type EdgCodexNativeExecAvailability, type EdgNativeCountAvailability, type EdgCodexNativeExecCellFact, type EdgCodexNativeExecCounts, type EdgClaudeNativeReplCounts, type EdgClaudeNativeReplFact, type EdgClaudeNativeReplInput, type EdgClaudeTranscriptCoverageFact, type EdgCodeModeKind, type EdgGraphListEntry, type EdgGraphListing, type EdgCodeModeSummaryBucket, type EdgGraphShapeSummary, type EdgSelectorTokenCounts, type EdgSummaryBucket, type EdgSummaryFilter, type EdgSummaryReport, type RawEdgSummaryQuery,
} from "./edg-summary.js";
