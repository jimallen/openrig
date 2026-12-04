import { describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { FakeContextUsageRecords } from "./helpers/fake-context-usage-records.js";
import { SqliteContextUsageRecords } from "../src/adapters/sqlite-context-usage-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import type { ContextUsageRecords, ContextUsageWrite } from "../src/domain/context-usage-records.js";
import { nodeId, type NodeId } from "../src/domain/node-id.js";
import { logicalId } from "../src/domain/logical-id.js";
import { timeTextOf } from "../src/domain/time-values.js";

const usage: ContextUsageWrite = { availability: "known", reason: null, source: "claude_statusline_json", usedPercentage: 67,
  remainingPercentage: 33, contextWindowSize: 200000, totalInputTokens: 120000, totalOutputTokens: 14000, currentUsage: "work",
  transcriptPath: "fixture:transcript", sessionId: "session-1", sessionName: "owner@rig", sampledAt: timeTextOf("1970-01-02T00:00:00.000Z") };
type Fixture = { records: ContextUsageRecords; ids: [NodeId, NodeId]; close(): void; drop(): void };
const cases: Array<[string, () => Fixture]> = [
  ["memory", () => { const records = new FakeContextUsageRecords(); return { records, ids: [nodeId("a"), nodeId("b")], close: () => records.close(), drop: () => records.dropTable() }; }],
  ["sqlite", () => { const db = createFullTestDb(); const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = repo.createRig("context-contract"); const a = repo.addNode(rig.id, logicalId("a"), { runtime: "claude-code" }); const b = repo.addNode(rig.id, logicalId("b"), { runtime: "claude-code" });
    return { records: new SqliteContextUsageRecords(db), ids: [a.id, b.id], close: () => db.close(), drop: () => { db.exec("DROP TABLE context_usage"); } }; }],
];
describe.each(cases)("ContextUsageRecords contract: %s", (_name, make) => {
  it("upserts by node and selects only requested records in batch", () => {
    const f = make(); const [a, b] = f.ids;
    try {
      expect(f.records.get(a)).toBeNull(); expect(f.records.getMany([])).toEqual([]);
      f.records.save(a, usage); f.records.save(b, { ...usage, usedPercentage: 20 }); f.records.save(a, { ...usage, usedPercentage: 73 });
      expect(f.records.get(a)).toMatchObject({ ...usage, nodeId: a, usedPercentage: 73, sampledAt: { text: "1970-01-02T00:00:00.000Z", at: "1970-01-02T00:00:00.000Z" } });
      expect(f.records.get(b)).toMatchObject({ nodeId: b, usedPercentage: 20 });
      expect(f.records.getMany([a, a]).map((row) => row.nodeId)).toEqual([a]);
      expect(f.records.getMany([b]).map((row) => row.usedPercentage)).toEqual([20]);
    } finally { f.close(); }
  });
  it("preserves unreadable source time text without inventing an instant", () => {
    const f = make(); const [a] = f.ids;
    try { f.records.save(a, { ...usage, sampledAt: timeTextOf("damaged-time") });
      expect(f.records.get(a)?.sampledAt).toEqual({ text: "damaged-time", at: null });
    } finally { f.close(); }
  });
  it("returns detached records", () => {
    const f = make(); const [a] = f.ids;
    try { f.records.save(a, usage); const read = f.records.get(a); if (!read) throw new Error("fixture missing");
      read.usedPercentage = 1; expect(f.records.get(a)?.usedPercentage).toBe(67);
    } finally { f.close(); }
  });
  it("reports missing and closed storage", () => {
    const f = make(); const [a] = f.ids; f.drop(); expect(() => f.records.get(a)).toThrow(); f.close();
    expect(() => f.records.save(a, usage)).toThrow();
  });
});
