import { assertValidContextUsageWrite, type ContextUsageRecord, type ContextUsageRecords, type ContextUsageWrite } from "../../src/domain/context-usage-records.js";
import type { NodeId } from "../../src/domain/node-id.js";
import { storedTimeOf } from "../../src/domain/time-values.js";

export class FakeContextUsageRecords implements ContextUsageRecords {
  private readonly rows: Map<NodeId, ContextUsageRecord> = new Map();
  private usable = true;
  close(): void { this.usable = false; }
  dropTable(): void { this.usable = false; }
  private check(): void { if (!this.usable) throw new Error("context usage storage unavailable"); }
  save(nodeId: NodeId, usage: ContextUsageWrite): void {
    this.check(); assertValidContextUsageWrite(usage); this.rows.set(nodeId, { ...usage, nodeId, sampledAt: usage.sampledAt === null ? null : storedTimeOf(usage.sampledAt) });
  }
  get(nodeId: NodeId): ContextUsageRecord | null {
    this.check(); const row = this.rows.get(nodeId); return row ? { ...row, sampledAt: row.sampledAt ? { ...row.sampledAt } : null } : null;
  }
  getMany(nodeIds: NodeId[]): ContextUsageRecord[] {
    this.check(); return [...new Set(nodeIds)].flatMap((nodeId) => { const row = this.get(nodeId); return row ? [row] : []; });
  }
}
