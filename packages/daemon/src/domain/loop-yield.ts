/**
 * Outbound port: yield control back to the host event loop between steps of a
 * multi-item domain batch (workspaces-4irw9).
 *
 * Transcript rotation yields between batched pane writes so one chunk never
 * monopolizes a single event-loop task.
 */
export interface LoopYield {
  yieldToLoop(): Promise<void>;
}
