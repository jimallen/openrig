import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { ReviewGatherer } from "../src/domain/review/gather.js";
import { SqliteReviewRecords } from "../src/adapters/sqlite-review-records.js";
import { nodeReviewFiles } from "../src/adapters/node-review-files.js";
import { SqliteMissionControlAuditSearch } from "../src/adapters/sqlite-mission-control-audit-search.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { storedTimeOf } from "../src/domain/time-values.js";
import type { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { systemClock } from "../src/adapters/system-clock.js";
const unusedIndexer = stubOf<SliceIndexer>({});

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() { const db = createDb(); opened.push(db); const items = new SqliteQueueItems(db); return { db, items }; }
function rows(db: ReturnType<typeof createDb>) {
  db.exec(`CREATE TABLE queue_items (qitem_id TEXT, ts_created TEXT, ts_updated TEXT, destination_session TEXT, state TEXT, priority TEXT, tier TEXT, tags TEXT, blocked_on TEXT, closure_required_at TEXT);
    INSERT INTO queue_items VALUES
      ('a','2026-01-01 10:00:00','u','human@host','pending','normal',NULL,'["slice:alpha"]',NULL,NULL),
      ('b','bad','u','agent@rig','blocked',NULL,NULL,'slice:alpha,workflow:w,instance:i','human@host',NULL),
      ('c','2026-01-01T10:00:00Z','u','agent@rig','in-progress','normal',NULL,'["slice:alpha"]',NULL,'2026-01-01T11:00:00Z'),
      ('d','t','u','human@host','done',NULL,NULL,'["slice:alpha"]',NULL,NULL),
      ('e','t','u','human@host','claimed',NULL,NULL,'["slice:beta"]',NULL,NULL),
      ('f','t','u','agent@rig','in-progress',NULL,NULL,'["slice:alpha"]',NULL,'2026-01-03T00:00:00Z'),
      ('g','t','u','human@host','handed-off',NULL,NULL,'["slice:alpha"]',NULL,NULL),
      ('h','t','u','human@host','in-progress',NULL,NULL,'["slice:alpha"]',NULL,NULL),
      ('i','t','u','agent@rig','pending',NULL,'human-gate','["slice:alpha"]',NULL,NULL);`);
}
const ids = (facts: { qitemId: string }[]) => facts.map(x => x.qitemId);
describe("review attention Queue reads", () => {
  it("returns tagged attention prefilter facts in row order, including legacy tags", () => {
    const { db, items } = fixture(); rows(db);
    const facts = items.reviewAttentionCandidates("slice:alpha");
    expect(ids(facts)).toEqual(["a", "b", "g", "h", "i"]); expect(facts[0]).toMatchObject({ summary: null, evidenceRef: null, createdAt: storedTimeOf("2026-01-01 10:00:00") });
    db.exec("ALTER TABLE queue_items ADD COLUMN summary TEXT; ALTER TABLE queue_items ADD COLUMN evidence_ref TEXT; UPDATE queue_items SET summary='s', evidence_ref='e' WHERE qitem_id='a'");
    expect(items.reviewAttentionCandidates("slice:alpha")[0]).toMatchObject({ summary: "s", evidenceRef: "e" });
  });
  it("returns all human-routed active candidates without a tag filter", () => {
    const { db, items } = fixture(); rows(db);
    expect(ids(items.reviewAttentionCandidates(null))).toEqual(["a", "b", "e", "g", "h", "i"]);
  });
  it("returns in-progress slice deadlines before the supplied ceiling, preserving stored text", () => {
    const { db, items } = fixture(); rows(db);
    const facts = items.reviewOverdueCandidates("2026-01-02T00:00:00Z");
    expect(ids(facts)).toEqual(["c"]); expect(facts[0]).toMatchObject({ closureRequiredAt: storedTimeOf("2026-01-01T11:00:00Z") });
  });
  it("handles absent and malformed stores without confusing their error behavior", () => {
    const { db, items } = fixture();
    expect(items.reviewAttentionCandidates(null)).toEqual([]); expect(items.reviewOverdueCandidates("2026-01-02")).toEqual([]);
    db.exec("CREATE TABLE queue_items (broken TEXT)");
    expect(() => items.reviewAttentionCandidates("slice:alpha")).toThrow();
    expect(() => items.reviewAttentionCandidates(null)).toThrow();
    expect(() => items.reviewOverdueCandidates("2026-01-02")).toThrow();
  });
  it("uses injected candidate facts and preserves tagged, rig-wide and overdue error boundaries", () => {
    const { db, items } = fixture();
    const a = { qitemId: qitemId("injected"), createdAt: storedTimeOf("2026-01-01T10:00:00Z"), updatedAt: storedTimeOf("2026-01-01T10:00:00Z"), destinationSession: "human@host", state: "in-progress", priority: "normal", tier: null, tags: '["slice:alpha","workflow:w","instance:i"]', summary: "injected summary", blockedOn: null, closureRequiredAt: storedTimeOf("2026-01-01T11:00:00Z"), evidenceRef: "proof" };
    const attention = vi.spyOn(items, "reviewAttentionCandidates").mockReturnValue([a]);
    const overdue = vi.spyOn(items, "reviewOverdueCandidates").mockReturnValue([a]);
    const g = new ReviewGatherer({ files: nodeReviewFiles, records: new SqliteReviewRecords(db), queueTransitions: new SqliteQueueTransitions(db), queueItems: items, indexer: unusedIndexer, actionQuestions: new SqliteMissionControlAuditSearch(db), repository: createNodeWorkspaceRepository(), clock: systemClock });
    expect(g["attentionForTag"]("slice:alpha")).toMatchObject([{ qitemId: "injected", summary: "injected summary", workflow: { instanceId: "i", workflowName: "w" } }]);
    expect(g["attentionForTag"]("slice:beta")).toEqual([]);
    expect(g["attentionAll"]()).toMatchObject([{ qitemId: "injected", evidenceRef: "proof" }]);
    expect(g["overdueWork"]("2026-01-01T12:00:00Z")).toMatchObject([{ qitemId: "injected", leg: "overdue" }]);
    expect(g["overdueWork"]("2026-01-01T10:30:00Z")).toEqual([]);
    attention.mockImplementation(() => { throw new Error("attention failure"); });
    expect(() => g["attentionForTag"]("slice:alpha")).toThrow("attention failure"); expect(() => g["attentionAll"]()).toThrow("attention failure");
    overdue.mockImplementation(() => { throw new Error("overdue failure"); }); expect(g["overdueWork"]("2026-01-01T12:00:00Z")).toEqual([]);
  });
  it("removes the three raw attention Queue scans", () => {
    const source = readFileSync(new URL("../src/domain/review/gather.ts", import.meta.url), "utf8");
    expect(source).not.toContain("AND tags LIKE ?\n           AND (tier = 'human-gate'");
    expect(source).not.toContain("WHERE state = 'in-progress'\n             AND closure_required_at IS NOT NULL");
    expect(source).not.toContain("AND (tier = 'human-gate'\n                OR destination_session LIKE 'human%'");
  });
  it("attentionForTag filters out malformed @external candidates returned by the prefilter (L557 M8)", () => {
    const { db, items } = fixture();
    const baseRow = {
      createdAt: storedTimeOf("2026-01-01T10:00:00Z"),
      updatedAt: storedTimeOf("2026-01-01T10:00:00Z"),
      state: "pending",
      priority: "normal",
      tier: null,
      tags: '["slice:alpha"]',
      summary: "summary",
      blockedOn: null,
      closureRequiredAt: null,
      evidenceRef: null,
    };
    const validExternal = { ...baseRow, qitemId: qitemId("valid-ext"), destinationSession: "mike@external" };
    const bareExternal = { ...baseRow, qitemId: qitemId("malformed-bare"), destinationSession: "@external" };
    const spacedExternal = { ...baseRow, qitemId: qitemId("malformed-space"), destinationSession: "bad space@external" };
    vi.spyOn(items, "reviewAttentionCandidates").mockReturnValue([validExternal, bareExternal, spacedExternal]);
    const g = new ReviewGatherer({ files: nodeReviewFiles, records: new SqliteReviewRecords(db), queueTransitions: new SqliteQueueTransitions(db), queueItems: items, indexer: unusedIndexer, actionQuestions: new SqliteMissionControlAuditSearch(db), repository: createNodeWorkspaceRepository(), clock: systemClock });
    const result = g["attentionForTag"]("slice:alpha");
    expect(result.map((entry) => entry.qitemId)).toEqual(["valid-ext"]);
  });
});
