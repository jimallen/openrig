// The `@openrig/daemon/edg` public surface (workspaces-q0ygw.1.1): the Executable Decision Graph core for the CLI's `rig graph`. Imports
// only the EDG context's own contract (domain/edg/ports.ts), which imports nothing but pure domain modules and node:crypto.
export {
  EDG_LIMITS, EDG_SPEC_VERSION, GRAPH_ID_PATTERN, STEP_ID_PATTERN,
  EdgRunner, canonicalHash, canonicalJson, certificateFor, decideNext, evaluateGuard, lastBytes, receiptPacket, resumeStepOf, runFromDocument, runToDocument, validateGraph,
  type Clock, type ConfinedCwd, type ConflictPolicy, type EdgGuard, type EdgRefusal, type EdgRefusalCode, type ExecStep, type GraphId,
  type GraphLimits, type GraphSpec, type GraphSpecBody, type GraphStore, type GraphValidation, type GuardScalar, type GuardView, type RunIdSource,
  type SelectorContext, type SelectorStepOutcome, type SelectorStepSummary,
  type SpillTarget, type StepExecution, type StepExecutor, type StepId, type StepObservation, type StepOutcome, type StepReceipt,
  type StepSelector, type WorkingDirectory,
  type Decision, type EdgRunnerPorts, type GraphRun, type GraphRunBody, type HaltReason, type RunStatus, type RunnerRefusal, type RunnerResult, type StepRecord, type StepState,
  type SubstitutionCertificate,
} from "./domain/edg/ports.js";

export type { EdgGraphSnapshotWire } from "./domain/edg/edg-snapshot.js";
