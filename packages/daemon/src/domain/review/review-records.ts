export interface ReviewWorkflowInstanceRow {
  readonly instanceId: string;
  readonly workflowName: string;
  readonly status: string;
  readonly currentStepId: string | null;
  readonly currentFrontierJson: string;
}

export type ReviewWorkflowInstances =
  | { kind: "available"; instances: ReviewWorkflowInstanceRow[] }
  | { kind: "schema_absent" };

export interface ReviewRecords {
  listActiveWorkflowInstances(): ReviewWorkflowInstances;
  classifyWorkflowReadFailure(error: unknown): "schema_absent" | "other";
  listSessionRuntimes(): Map<string, string>;
}
