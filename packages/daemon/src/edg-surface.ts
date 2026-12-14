// The `@openrig/daemon/edg` public surface (workspaces-q0ygw.1.1): the Executable Decision Graph core for the CLI's `rig graph`. Imports
// only the EDG context's own contract (domain/edg/ports.ts), which imports nothing but pure domain modules and node:crypto.
export {
  EDG_LIMITS, EDG_SPEC_VERSION, GRAPH_ID_PATTERN, STEP_ID_PATTERN,
  canonicalHash, canonicalJson, evaluateGuard, lastBytes, validateGraph,
  type Clock, type ConfinedCwd, type ConflictPolicy, type EdgGuard, type EdgRefusal, type EdgRefusalCode, type ExecStep, type GraphId,
  type GraphLimits, type GraphSpec, type GraphSpecBody, type GraphStore, type GraphValidation, type GuardScalar, type GuardView, type RunIdSource,
  type SpillTarget, type StepExecution, type StepExecutor, type StepId, type StepObservation, type StepOutcome, type StepReceipt,
  type StepSelector, type WorkingDirectory,
} from "./domain/edg/ports.js";
