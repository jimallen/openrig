import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { sqliteConnectionOf } from "../src/adapters/sqlite-connection-identity.js";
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
function fixture() { const db = createDb(); opened.push(db); return { db, items: new SqliteQueueItems(db), transitions: new SqliteQueueTransitions(db) }; }
function schema(db: ReturnType<typeof createDb>) { db.exec(`CREATE TABLE queue_transitions (qitem_id TEXT, ts TEXT, actor_session TEXT, closure_target TEXT, closure_reason TEXT);
  INSERT INTO queue_transitions VALUES ('sqlite','2026-01-01 11:00:00','a@rig',NULL,'handed_off_to'),
  ('iso','2026-01-01T10:00:00Z','b@rig','c@rig','handed_off_to'),('bad','z-bad','b@rig','c@rig','handed_off_to'),
  ('old','2025-12-31T23:59:59Z','a@rig','c@rig','handed_off_to'),('other','2026-01-01T12:00:00Z','a@rig','c@rig','no-follow-on'),
  ('null',NULL,'a@rig','c@rig','handed_off_to');`); }
describe("review settled Queue transition port", () => {
  it("returns narrowed handoffs in stored-text order with nullable destinations and missing summaries", () => {
    const { db, transitions } = fixture(); schema(db);
    expect(transitions.reviewSettledCandidates("2026-01-01")).toEqual([
      { qitemId: "bad", at: storedTimeOf("z-bad"), actorSession: "b@rig", closureTarget: "c@rig", summary: null },
      { qitemId: "iso", at: storedTimeOf("2026-01-01T10:00:00Z"), actorSession: "b@rig", closureTarget: "c@rig", summary: null },
      { qitemId: "sqlite", at: storedTimeOf("2026-01-01 11:00:00"), actorSession: "a@rig", closureTarget: null, summary: null },
    ]);
  });
  it("checks optional summary shape per call and keeps a missing joined item", () => {
    const { db, transitions } = fixture(); schema(db);
    db.exec("CREATE TABLE queue_items (qitem_id TEXT); INSERT INTO queue_items VALUES ('iso')");
    expect(transitions.reviewSettledCandidates("2026-01-01")[1]?.summary).toBeNull();
    db.exec("ALTER TABLE queue_items ADD COLUMN summary TEXT; UPDATE queue_items SET summary='summary' WHERE qitem_id='iso'");
    expect(transitions.reviewSettledCandidates("2026-01-01")[1]?.summary).toBe("summary");
    expect(transitions.reviewSettledCandidates("2026-01-01")[2]?.summary).toBeNull();
  });
  it("detects transition table creation and removal per call and propagates malformed stores", () => {
    const { db, transitions } = fixture(); expect(transitions.reviewSettledCandidates("2026-01-01")).toEqual([]);
    schema(db); expect(transitions.reviewSettledCandidates("2026-01-01")).toHaveLength(3);
    db.exec("DROP TABLE queue_transitions"); expect(transitions.reviewSettledCandidates("2026-01-01")).toEqual([]);
    db.exec("CREATE TABLE queue_transitions (broken TEXT)"); expect(() => transitions.reviewSettledCandidates("2026-01-01")).toThrow();
  });
  it("uses injected transition facts for Instant order, shared count and error fallback", () => {
    const { db, items, transitions } = fixture();
    const read = vi.spyOn(transitions, "reviewSettledCandidates").mockReturnValue([
      { qitemId: qitemId("early"), at: storedTimeOf("2026-01-01T10:00:00Z"), actorSession: "a@rig", closureTarget: "b@rig", summary: "early" },
      { qitemId: qitemId("late"), at: storedTimeOf("2026-01-01 11:00:00"), actorSession: "b@rig", closureTarget: null, summary: null },
      { qitemId: qitemId("tie"), at: storedTimeOf("2026-01-01 10:00:00"), actorSession: "e@rig", closureTarget: "f@rig", summary: "tie" },
      { qitemId: qitemId("bad"), at: storedTimeOf("bad"), actorSession: "c@rig", closureTarget: "d@rig", summary: null },
      { qitemId: qitemId("old"), at: storedTimeOf("2025-12-31T23:00:00Z"), actorSession: "c@rig", closureTarget: "d@rig", summary: null },
    ]);
    const g = new ReviewGatherer({ files: nodeReviewFiles, records: new SqliteReviewRecords(db), queueItems: items, queueTransitions: transitions, indexer: unusedIndexer, actionQuestions: new SqliteMissionControlAuditSearch(db), repository: createNodeWorkspaceRepository(), clock: systemClock });
    expect(g["settledToday"]("2026-01-01T00:00:00Z")).toEqual({ settled: [
      { qitemId: "late", fromSession: "b@rig", toSession: "unknown", summary: null, closedAtIso: "2026-01-01 11:00:00" },
      { qitemId: "early", fromSession: "a@rig", toSession: "b@rig", summary: "early", closedAtIso: "2026-01-01T10:00:00Z" },
      { qitemId: "tie", fromSession: "e@rig", toSession: "f@rig", summary: "tie", closedAtIso: "2026-01-01 10:00:00" },
    ], handoffsToday: 3 });
    expect(read).toHaveBeenCalledWith("2026-01-01"); read.mockImplementation(() => { throw new Error("settled read failed"); });
    expect(g["settledToday"]("2026-01-01T00:00:00Z")).toEqual({ settled: [], handoffsToday: 0 });
  });
  it("keeps raw database access out of the review gatherer and distinguishes connections on the Queue transition adapter", () => {
    const { db, transitions } = fixture();
    const { db: otherDb } = fixture();
    expect(sqliteConnectionOf(transitions).sharesConnectionWith(db)).toBe(true);
    expect(sqliteConnectionOf(transitions).sharesConnectionWith(otherDb)).toBe(false);
    const source = readFileSync(new URL("../src/domain/review/gather.ts", import.meta.url), "utf8");
    expect(source).not.toContain("better-sqlite3");
  });
  it("removes the settled handoff SQL from the gatherer", () => {
    const source = readFileSync(new URL("../src/domain/review/gather.ts", import.meta.url), "utf8");
    expect(source).not.toContain("FROM queue_transitions t");
  });
});
