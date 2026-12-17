import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { ReviewGatherer } from "../src/domain/review/gather.js";
import { SqliteReviewRecords } from "../src/adapters/sqlite-review-records.js";
import { nodeReviewFiles } from "../src/adapters/node-review-files.js";
import { SqliteMissionControlAuditSearch } from "../src/adapters/sqlite-mission-control-audit-search.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { storedTimeOf } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";
import type { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { systemClock } from "../src/adapters/system-clock.js";
const unusedIndexer = stubOf<SliceIndexer>({});
const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() { const db = createDb(); opened.push(db); return { db, items: new SqliteQueueItems(db) }; }
const states = ["pending", "in-progress", "claimed", "blocked", "handed-off"];
function seed(db: ReturnType<typeof createDb>) {
  db.exec(`CREATE TABLE queue_items (qitem_id TEXT, ts_created TEXT, ts_updated TEXT, destination_session TEXT, state TEXT, priority TEXT, tier TEXT, tags TEXT, blocked_on TEXT, closure_required_at TEXT);
    INSERT INTO queue_items VALUES
    ('a','t','2026-01-01 10:00:00','a@rig','pending','normal',NULL,'["slice:alpha"]',NULL,NULL),
    ('b','t','2026-01-01T11:00:00Z','b@rig','blocked',NULL,NULL,'["slice:alpha"]','blocker',NULL),
    ('c','t','2026-01-01T12:00:00Z','c@rig','done',NULL,NULL,'["slice:alpha"]',NULL,NULL),
    ('d','t','2025-12-31T23:00:00Z','d@rig','done',NULL,NULL,'["slice:alpha"]',NULL,NULL),
    ('e','t','2026-01-01T13:00:00Z','e@rig','done',NULL,NULL,'["other"]',NULL,NULL),
    ('f','t','bad','f@rig','claimed',NULL,NULL,'slice:alpha-extra',NULL,NULL);`);
}
describe("review roster Queue reads", () => {
  it("checks the live table per call and returns active holders with optional summary", () => {
    const { db, items } = fixture(); expect(items.reviewQueuePresent()).toBe(false); seed(db); expect(items.reviewQueuePresent()).toBe(true);
    expect(items.reviewHolderCandidates(states).map(x => x.qitemId)).toEqual(["a", "b", "f"]);
    expect(items.reviewHolderCandidates(states)[0]).toMatchObject({ summary: null, updatedAt: storedTimeOf("2026-01-01 10:00:00") });
    db.exec("ALTER TABLE queue_items ADD COLUMN summary TEXT; UPDATE queue_items SET summary='hello' WHERE qitem_id='a'");
    expect(items.reviewHolderCandidates(states)[0]).toMatchObject({ summary: "hello" });
    db.exec("DROP TABLE queue_items"); expect(items.reviewQueuePresent()).toBe(false); seed(db); expect(items.reviewQueuePresent()).toBe(true);
  });
  it("does not parse merely carried stored times while constructing roster facts", () => {
    const { db, items } = fixture(); seed(db);
    const problematic = Buffer.from("2026-01-01 10:00:00");
    db.prepare("UPDATE queue_items SET ts_created = ?, ts_updated = ?, closure_required_at = ? WHERE qitem_id = ?").run(problematic, problematic, problematic, "a");
    const fact = must(items.reviewHolderCandidates(states)[0]);
    expect(fact.createdAt?.text).toEqual(problematic); expect(fact.updatedAt?.text).toEqual(problematic); expect(fact.closureRequiredAt?.text).toEqual(problematic);
    expect(() => fact.updatedAt?.at).toThrow();
  });
  it("returns recent non-active slice prefilter candidates at the stored day floor", () => {
    const { db, items } = fixture(); seed(db);
    expect(items.reviewRecentHolderCandidates("2026-01-01", states).map(x => x.qitemId)).toEqual(["c"]);
    expect(items.reviewRecentHolderCandidates("2025-12-31", states).map(x => x.qitemId)).toEqual(["c", "d"]);
  });
  it("streams active tag prefilter candidates without an early limit, retaining LIKE behavior", () => {
    const { db, items } = fixture(); seed(db);
    expect(Array.from(items.reviewSliceTagCandidates("alpha", states))).toEqual(['["slice:alpha"]', '["slice:alpha"]', 'slice:alpha-extra']);
    expect(Array.from(items.reviewSliceTagCandidates("missing", states))).toEqual([]);
  });
  it("keeps the active tag scan as a live SQLite iterator until consumed", () => {
    const { db, items } = fixture(); seed(db);
    const stream = items.reviewSliceTagCandidates("alpha", states);
    try { expect(() => db.prepare("DELETE FROM queue_items WHERE 1=0").run()).toThrow(/busy/); }
    finally { expect(Array.from(stream)).toEqual(['["slice:alpha"]', '["slice:alpha"]', 'slice:alpha-extra']); }
    expect(db.prepare("SELECT 1 AS n").get()).toEqual({ n: 1 });
  });
  it("finds a canonical slice past many suffix candidates and releases the iterator on the match", () => {
    const { db, items } = fixture(); seed(db); db.exec("DELETE FROM queue_items");
    const insert = db.prepare("INSERT INTO queue_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (let i = 0; i < 150; i++) insert.run(`noise-${String(i)}`, "t", "u", "agent@rig", "pending", null, null, '["slice:alpha-extra"]', null, null);
    insert.run("matching", "t", "u", "agent@rig", "pending", null, null, '["slice:alpha"]', null, null);
    const g = new ReviewGatherer({ files: nodeReviewFiles, records: new SqliteReviewRecords(db), queueTransitions: new SqliteQueueTransitions(db), queueItems: items, indexer: unusedIndexer, actionQuestions: new SqliteMissionControlAuditSearch(db), repository: createNodeWorkspaceRepository(), clock: systemClock });
    expect(g["hasActiveQitem"]("alpha")).toBe(true);
    expect(() => db.prepare("DELETE FROM queue_items WHERE 1=0").run()).not.toThrow();
  });
  it("returns an empty roster on an absent Queue table before parsing the date", () => {
    const { db, items } = fixture();
    const g = new ReviewGatherer({ files: nodeReviewFiles, records: new SqliteReviewRecords(db), queueTransitions: new SqliteQueueTransitions(db), queueItems: items, indexer: unusedIndexer, actionQuestions: new SqliteMissionControlAuditSearch(db), repository: createNodeWorkspaceRepository(), clock: systemClock });
    expect(g["rigRoster"]("bad date")).toEqual([]);
  });
  it("propagates read failures on missing or malformed tables after presence checks", () => {
    const { db, items } = fixture(); const reads = [() => items.reviewHolderCandidates(states), () => items.reviewRecentHolderCandidates("2026-01-01", states), () => Array.from(items.reviewSliceTagCandidates("alpha", states))];
    for (const read of reads) expect(read).toThrow(); db.exec("CREATE TABLE queue_items (broken TEXT)"); for (const read of reads) expect(read).toThrow();
  });
  it("uses injected facts for holders, recent roster and canonical active signal with early exit", () => {
    const { db, items } = fixture();
    const fact = { qitemId: qitemId("q"), createdAt: storedTimeOf("2026-01-01T00:00:00Z"), updatedAt: storedTimeOf("2026-01-01T11:00:00Z"), destinationSession: "agent@rig", state: "pending", priority: null, tier: null, tags: '["slice:alpha"]', summary: "work", blockedOn: null, closureRequiredAt: null, evidenceRef: null };
    vi.spyOn(items, "reviewQueuePresent").mockReturnValue(true);
    const holders = vi.spyOn(items, "reviewHolderCandidates").mockReturnValue([fact]);
    const recent = vi.spyOn(items, "reviewRecentHolderCandidates").mockReturnValue([{ ...fact, qitemId: qitemId("old"), destinationSession: "recent@rig", state: "done" }]);
    const tags = vi.spyOn(items, "reviewSliceTagCandidates").mockImplementation(function* () { yield '["slice:alpha-extra"]'; yield '["slice:alpha"]'; throw new Error("must stop after match"); });
    const g = new ReviewGatherer({ files: nodeReviewFiles, records: new SqliteReviewRecords(db), queueTransitions: new SqliteQueueTransitions(db), queueItems: items, indexer: unusedIndexer, actionQuestions: new SqliteMissionControlAuditSearch(db), repository: createNodeWorkspaceRepository(), clock: systemClock });
    expect(g["agentsForSlices"](["alpha"])).toMatchObject([{ sessionName: "agent@rig", doing: "work", holdsCount: 1 }]);
    expect(g["rigRoster"]("2026-01-01T10:00:00Z")).toMatchObject([{ sessionName: "agent@rig" }, { sessionName: "recent@rig", doing: "no tracked work item" }]);
    expect(g["hasActiveQitem"]("alpha")).toBe(true); expect(tags).toHaveBeenCalled();
    tags.mockReturnValue(['["slice:alpha-extra"]']); expect(g["hasActiveQitem"]("alpha")).toBe(false);
    holders.mockImplementation(() => { throw new Error("holder read failed"); }); expect(() => g["agentsForSlices"](null)).toThrow("holder read failed");
    holders.mockReturnValue([]); recent.mockImplementation(() => { throw new Error("recent read failed"); }); expect(() => g["rigRoster"]("2026-01-01T10:00:00Z")).toThrow("recent read failed");
    tags.mockImplementation(() => { throw new Error("tag read failed"); }); expect(() => g["hasActiveQitem"]("alpha")).toThrow("tag read failed");
  });
  it("keeps the three review Queue scans out of the gatherer", () => {
    const source = readFileSync(new URL("../src/domain/review/gather.ts", import.meta.url), "utf8");
    expect(source).not.toContain('this.tableExists("queue_items")');
    expect(source).not.toContain("SELECT tags FROM queue_items WHERE state IN");
    expect(source).not.toContain("FROM queue_items\n         WHERE state IN");
    expect(source).not.toContain("FROM queue_items\n         WHERE ts_updated >= ?");
  });
});
