/** Cross-aggregate facts used to name and select attention-board items. */
export interface AttentionBoard {
  activeRigIds(): string[];
  recentBoundWorkflowIds(): string[];
  rigName(rigId: string): string | null;
}
