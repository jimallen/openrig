// The EDG context's published contract (workspaces-q0ygw.1.1): the outbound ports its runner needs from the world, in the context's own
// words, and the names another package may import (through @openrig/daemon/edg). Phase 1's adapters live in the CLI (the steps run in the
// invoking seat's own process context); Phase 3 adds daemon adapters for the same ports. Nothing here does I/O.
import type { Instant } from "../time-values.js";
import type { SelectorContext } from "./edg-receipt-cap.js";
import type { GraphId, StepId, StepOutcome } from "./edg-types.js";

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
}

/** Runs one step. Never throws for anything the step did: a missing program is an outcome (spawn_failed), so is a timeout. */
export interface StepExecutor {
  execute(step: StepExecution, spill: SpillTarget): Promise<StepObservation>;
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

export interface Clock { now(): Instant }

export interface RunIdSource { mint(): GraphId }

export type { ConflictPolicy, EdgGuard, ExecStep, GraphId, GraphLimits, GraphSpec, GraphSpecBody, GuardScalar, StepId, StepOutcome, StepReceipt } from "./edg-types.js";
export { EDG_LIMITS, EDG_SPEC_VERSION, GRAPH_ID_PATTERN, STEP_ID_PATTERN } from "./edg-types.js";
export { validateGraph, type EdgRefusal, type EdgRefusalCode, type GraphValidation } from "./edg-validator.js";
export { evaluateGuard, lastBytes, type GuardView } from "./edg-guards.js";
export { canonicalHash, canonicalJson } from "./edg-hash.js";
export { EdgRunner, type EdgRunnerPorts, type RunnerRefusal, type RunnerResult } from "./edg-runner.js";
export { fromDocument as runFromDocument, toDocument as runToDocument, type GraphRun, type GraphRunBody, type HaltReason, type RunStatus, type StepRecord, type StepState } from "./edg-run.js";
export { decideNext, type Decision } from "./edg-scheduler.js";
export { receiptPacket, resumeStepOf, selectorContextOf, type SelectorContext, type SelectorStepOutcome, type SelectorStepSummary } from "./edg-receipt-cap.js";
export { certificateFor, type SubstitutionCertificate } from "./edg-certificate.js";

export type { EdgGraphSnapshotWire } from "./edg-snapshot.js";
