import { describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { FakeContextUsageRecords } from "./helpers/fake-context-usage-records.js";
import { testContextUsageStore } from "./helpers/context-usage-store.js";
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
interface Fixture { records: ContextUsageRecords; ids: [NodeId, NodeId]; close(): void; drop(): void }
const cases: [string, () => Fixture][] = [
  ["memory", () => { const records = new FakeContextUsageRecords(); return { records, ids: [nodeId("a"), nodeId("b")], close: () => { records.close(); }, drop: () => { records.dropTable(); } }; }],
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
  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])("refuses non-finite writes without changing the prior record", (value) => {
    const f = make(); const [a] = f.ids;
    try {
      f.records.save(a, usage);
      expect(() => { f.records.save(a, { ...usage, usedPercentage: value }); }).toThrow("context_usage_numeric_invalid: usedPercentage");
      expect(f.records.get(a)?.usedPercentage).toBe(67);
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
    expect(() => { f.records.save(a, usage); }).toThrow();
  });
});

describe("SQLite context usage numeric boundary", () => {
  it.each([
    ["BLOB percentage", "used_percentage", Buffer.from("bad")],
    ["TEXT percentage", "used_percentage", "bad"],
    ["infinite percentage", "used_percentage", Number.POSITIVE_INFINITY],
    ["negative infinite percentage", "used_percentage", Number.NEGATIVE_INFINITY],
    ["BLOB token count", "total_input_tokens", Buffer.from("bad")],
    ["TEXT token count", "total_input_tokens", "bad"],
    ["fractional token count", "total_input_tokens", 1.5],
  ])("marks %s unavailable without returning the corrupt number", (_case, column, value) => {
    const db = createFullTestDb();
    try {
      const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const rig = repo.createRig("context-corrupt");
      const node = repo.addNode(rig.id, logicalId("a"), { runtime: "claude-code" });
      const records = new SqliteContextUsageRecords(db);
      records.save(node.id, usage);
      db.prepare(`UPDATE context_usage SET ${column} = ? WHERE node_id = ?`).run(value, node.id);
      expect(records.get(node.id)).toMatchObject({ availability: "unknown", reason: "stored_numeric_unavailable", usedPercentage: null, totalInputTokens: null });
      expect(records.getMany([node.id])).toMatchObject([{ availability: "unknown", reason: "stored_numeric_unavailable" }]);
      const store = testContextUsageStore(db, { host: { homeDir: () => "/unused" }, stateDir: "/unused" });
      expect(store.getForNode(node.id, "owner@rig")).toMatchObject({ availability: "unknown", reason: "stored_numeric_unavailable", fresh: false, usedPercentage: null });
    } finally { db.close(); }
  });

  it.each([
    ["NaN", Number.NaN], ["positive infinity", Number.POSITIVE_INFINITY], ["negative infinity", Number.NEGATIVE_INFINITY],
  ])("refuses to store %s and preserves the previous record", (_name, bad) => {
    const db = createFullTestDb();
    try {
      const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const rig = repo.createRig("context-write-corrupt");
      const node = repo.addNode(rig.id, logicalId("a"), { runtime: "claude-code" });
      const records = new SqliteContextUsageRecords(db);
      records.save(node.id, usage);
      expect(() => { records.save(node.id, { ...usage, usedPercentage: bad }); }).toThrow("context_usage_numeric_invalid: usedPercentage");
      expect(records.get(node.id)).toMatchObject({ availability: "known", usedPercentage: 67 });
    } finally { db.close(); }
  });

  it.each([
    ["remainingPercentage", Number.NaN],
    ["remainingPercentage", Number.POSITIVE_INFINITY],
    ["remainingPercentage", Number.NEGATIVE_INFINITY],
    ["contextWindowSize", 1.5],
    ["totalInputTokens", Number.MAX_SAFE_INTEGER + 1],
    ["totalOutputTokens", 1.5],
  ] as const)("refuses an invalid %s before writing", (field, bad) => {
    const db = createFullTestDb();
    try {
      const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const rig = repo.createRig("context-write-field");
      const node = repo.addNode(rig.id, logicalId("a"), { runtime: "claude-code" });
      const records = new SqliteContextUsageRecords(db);
      records.save(node.id, usage);
      expect(() => { records.save(node.id, { ...usage, [field]: bad }); }).toThrow(`context_usage_numeric_invalid: ${field}`);
      expect(records.get(node.id)).toMatchObject({ availability: "known", usedPercentage: 67 });
    } finally { db.close(); }
  });

  it("preserves valid fractional percentages", () => {
    const db = createFullTestDb();
    try {
      const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const rig = repo.createRig("context-fraction");
      const node = repo.addNode(rig.id, logicalId("a"), { runtime: "claude-code" });
      const records = new SqliteContextUsageRecords(db);
      records.save(node.id, { ...usage, usedPercentage: 67.5 });
      expect(records.get(node.id)).toMatchObject({ availability: "known", usedPercentage: 67.5 });
    } finally { db.close(); }
  });
});
