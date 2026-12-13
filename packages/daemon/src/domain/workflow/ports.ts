// The workflow context's published offering to the other domain contexts: every name another domain folder imports from
// it (workspaces-43k2.18, under Jim's Q001 rule that ports.ts is a context's contract). Re-exports only; the code lives where it
// did. A new cross-context import of workflow goes through this file.
export { findSliceWorkflowBinding } from "./slice-workflow-binding.js";
export { projectCurrentStep, projectPhaseDefinitions, projectSpecGraph } from "./slice-workflow-projection.js";
export type { CurrentStepPayload, PhaseDefinition, SpecGraphPayload } from "./slice-workflow-projection.js";
export { evaluateStepDeadline } from "./workflow-deadline.js";
export type { WorkflowDeadlineVerdict } from "./workflow-deadline.js";
export type { EnsureStuckExceptionItem } from "./workflow-exception-escalation.js";
export type { WorkflowInstances } from "./workflow-instances.js";
export type { WorkflowSpecCache } from "./workflow-spec-cache.js";
export type { WorkflowStepTrails } from "./workflow-step-trails.js";
export { compileProjectLifecycle } from "./project-lifecycle-compiler.js";
export type { LifecycleCompilation, LifecycleGraphSource, LifecycleSourceDigest, ProjectLifecycleFiles } from "./project-lifecycle-compiler.js";
export { inspectStoredWorkflowGraph } from "./workflow-reconciliation.js";
export type { WorkflowReconciliationFiles } from "./workflow-reconciliation.js";
export type { WorkflowSpec, WorkflowStepSpec, WorkflowExitKind, WorkflowAgentHarness, WorkflowGateSpec } from "./workflow-types.js";
export { isRetainedWorkflowSpec } from "./workflow-specs.js";
export type { StoredWorkflowSpec, WorkflowSpecs } from "./workflow-specs.js";
