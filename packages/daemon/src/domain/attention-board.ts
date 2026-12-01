import type { QueueRepository } from "./queue-repository.js";

/** Cross-aggregate facts used to name and select attention-board items. */
export interface AttentionBoard {
  activeRigIds(): string[];
  recentBoundWorkflowIds(): string[];
  rigName(rigId: string): string | null;
  /** TRANSITIONAL: the board reads on the same connection as the queue repository; removed when the raw handle goes. */
  servesRepository(repo: QueueRepository): boolean;
}
