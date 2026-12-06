export interface ReviewWorkflowInstanceRow {
  readonly instanceId: string;
  readonly workflowName: string;
  readonly status: string;
  readonly currentStepId: string | null;
  readonly currentFrontierJson: string;
}

export interface ReviewRecords {
  listActiveWorkflowInstances(): ReviewWorkflowInstanceRow[];
  listSessionRuntimes(): Map<string, string>;
}
