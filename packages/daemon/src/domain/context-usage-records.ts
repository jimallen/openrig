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

export interface ContextUsageRecords {
  save(nodeId: NodeId, usage: ContextUsageWrite): void;
  get(nodeId: NodeId): ContextUsageRecord | null;
  getMany(nodeIds: NodeId[]): ContextUsageRecord[];
}
