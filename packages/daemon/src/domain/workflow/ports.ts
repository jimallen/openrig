// The workflow context's published offering to the other domain contexts: every name another domain folder imports from
// it (workspaces-43k2.18, under Jim's Q001 rule that ports.ts is a context's contract). Re-exports only; the code lives where it
// did. A new cross-context import of workflow goes through this file.
export { findSliceWorkflowBinding } from "./slice-workflow-binding.js";
export { projectCurrentStep, projectPhaseDefinitions, projectSpecGraph } from "./slice-workflow-projection.js";
export type { CurrentStepPayload, PhaseDefinition, SpecGraphPayload } from "./slice-workflow-projection.js";
export { evaluateStepDeadline } from "./workflow-deadline.js";
export type { WorkflowDeadlineVerdict } from "./workflow-deadline.js";
export type { EnsureStuckExceptionItem } from "./workflow-exception-escalation.js";
export type {
  LifecycleObligationFacts,
  LifecycleQueueTransitionFact,
  LifecycleStepClosureFact,
  StoredTrailIdentityProvenance,
  WorkflowInstances,
} from "./workflow-instances.js";
export {
  WORKFLOW_GUARDED_EXEC_KEYS, WORKFLOW_GUARDED_EXEC_OUTCOME_KEYS, WORKFLOW_STEP_KEYS, parseWorkflowSpec,
  type WorkflowSpecCache,
} from "./workflow-spec-cache.js";
export type { WorkflowStepTrails } from "./workflow-step-trails.js";
export { compileProjectLifecycle } from "./project-lifecycle-compiler.js";
export type { LifecycleCompilation, LifecycleGraphSource, LifecycleSourceDigest, ProjectLifecycleFiles } from "./project-lifecycle-compiler.js";
export { inspectStoredWorkflowGraph } from "./workflow-reconciliation.js";
export type { WorkflowReconciliationFiles } from "./workflow-reconciliation.js";
export {
  WORKFLOW_GUARDED_EXEC_DEFAULT_EXITS, WORKFLOW_STEP_EXECUTORS, isLiveWorkflowInstanceStatus,
  type WorkflowAgentHarness, type WorkflowExitKind, type WorkflowGateSpec, type WorkflowGuardedExecDefaultExit,
  type WorkflowGuardedExecOutcome, type WorkflowGuardedExecSpec, type WorkflowSpec, type WorkflowStepExecutor, type WorkflowStepSpec,
} from "./workflow-types.js";
export {
  DAEMON_EDG_ACTOR,
  FAIL_CLOSED_EXECUTABLE_RESOLVER, FAIL_CLOSED_GUARDED_EXEC_POLICY, FORBIDDEN_GUARDED_EXEC_EXECUTABLES, GUARDED_EXEC_EXECUTABLE_CHECK_SCOPE,
  GUARDED_EXEC_LIMITS, evaluateGuardedExecPolicy, isAllowedGuardedExecutable, matchesAllowedCommand, parseAllowedCommandsConfig,
  type ExecutableResolutionResult, type GuardedExecAllowedCommand, type GuardedExecAllowlistByRig,
  type GuardedExecDenialCode, type GuardedExecPolicy, type GuardedExecPolicyReader, type GuardedExecPolicyVerdict,
  type GuardedExecutableResolver, type UntrustedProvenanceReason,
  type WorkflowSpecProvenance, type WorkflowSpecProvenanceReader,
} from "./workflow-guarded-exec-policy.js";
export {
  EdgWorkflowExecutor,
  buildDeniedGuardedExecSnapshot,
  buildGuardedExecGraphId,
  buildGuardedExecSnapshot,
  selectGuardedExecOutcome,
  type EdgWorkflowExecutorOpts,
  type GuardedExecDispatchRequest,
  type GuardedExecProcessExecutor,
  type GuardedExecSpillPathsPort,
  type GuardedExecStepCompletion,
  type GuardedExecWorkingDirectoryFactory,
  type SelectedGuardedExecOutcome,
} from "./edg-workflow-executor.js";
export {
  runWorkflowBootSweep,
  type WorkflowBootSweepDeps,
  type WorkflowBootSweepResult,
} from "./workflow-boot-sweep.js";
export { isRetainedWorkflowSpec } from "./workflow-specs.js";
export type { StoredWorkflowSpec, WorkflowSpecs } from "./workflow-specs.js";
