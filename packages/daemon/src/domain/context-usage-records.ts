import type { ContextUsage } from "./context-usage-types.js";
import type { NodeId } from "./node-id.js";
import type { StoredTime, TimeText } from "./time-values.js";

/** A persisted usage sample, without the freshness decision made when it is read. */
export type ContextUsageRecord = Omit<ContextUsage, "sampledAt" | "fresh" | "clientCostEstimateUsd"> & {
  nodeId: NodeId;
  sampledAt: StoredTime | null;
};

/** A source's timestamp is stored verbatim; it need not be parseable. */
export type ContextUsageWrite = Omit<ContextUsageRecord, "nodeId" | "sampledAt"> & { sampledAt: TimeText | null };

/** A context sample cannot be persisted with a malformed numeric field. */
export class ContextUsageNumericError extends Error {
  readonly code = "context_usage_numeric_invalid";
  readonly field: string;
  constructor(field: string) {
    super(`context_usage_numeric_invalid: ${field}`);
    this.field = field;
    this.name = "ContextUsageNumericError";
  }
}

/** Validate numeric write facts before an adapter persists a sample. */
export function assertValidContextUsageWrite(usage: ContextUsageWrite): void {
  const fractional = [["usedPercentage", usage.usedPercentage], ["remainingPercentage", usage.remainingPercentage]] as const;
  const integer = [["contextWindowSize", usage.contextWindowSize], ["totalInputTokens", usage.totalInputTokens],
    ["totalOutputTokens", usage.totalOutputTokens]] as const;
  for (const [field, value] of fractional) {
    if (value !== null && (typeof value !== "number" || !Number.isFinite(value))) throw new ContextUsageNumericError(field);
  }
  for (const [field, value] of integer) {
    if (value !== null && (typeof value !== "number" || !Number.isSafeInteger(value))) throw new ContextUsageNumericError(field);
  }
}

export interface ContextUsageRecords {
  save(nodeId: NodeId, usage: ContextUsageWrite): void;
  get(nodeId: NodeId): ContextUsageRecord | null;
  getMany(nodeIds: NodeId[]): ContextUsageRecord[];
}
