import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { nodeReviewFiles } from "../src/adapters/node-review-files.js";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { ReviewGatherer } from "../src/domain/review/gather.js";
import { SqliteReviewRecords } from "../src/adapters/sqlite-review-records.js";
import { SqliteMissionControlAuditSearch } from "../src/adapters/sqlite-mission-control-audit-search.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { storedTimeOf } from "../src/domain/time-values.js";
import { qitemId } from "../src/domain/qitem-id.js";
import type { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { systemClock } from "../src/adapters/system-clock.js";
const unusedIndexer = stubOf<SliceIndexer>({});

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() { const db = createDb(); opened.push(db); return { db, items: new SqliteQueueItems(db) }; }

describe("review workflow Queue reads", () => {
  it("reads the selected frontier packet, including terminal and nullable facts", () => {
    const { db, items } = fixture();
    db.exec(`CREATE TABLE queue_items (qitem_id TEXT, state TEXT, destination_session TEXT, ts_created TEXT, claimed_at TEXT, closure_required_at TEXT);
      INSERT INTO queue_items VALUES ('p','done','owner@rig','2026-01-01 10:00:00',NULL,'2026-01-02T00:00:00Z');`);
    expect(items.reviewFrontierPacketOf(qitemId("p"))).toEqual({ qitemId: "p", state: "done", destinationSession: "owner@rig", createdAt: storedTimeOf("2026-01-01 10:00:00"), claimedAt: null, closureRequiredAt: storedTimeOf("2026-01-02T00:00:00Z") });
    expect(items.reviewFrontierPacketOf(qitemId("absent"))).toBeNull();
  });
  it("returns active instance exception candidates in row order, preserving LIKE behavior and null facts", () => {
    const { db, items } = fixture();
    db.exec(`CREATE TABLE queue_items (qitem_id TEXT, state TEXT, destination_session TEXT, tier TEXT, ts_created TEXT, summary TEXT, tags TEXT);
      INSERT INTO queue_items VALUES ('z','pending','a@rig',NULL,'2026-01-01 10:00:00',NULL,'["instance:run_1","workflow-exception"]'),
      ('a','blocked','b@rig','human-gate','bad','s','["instance:runX1","workflow-exception"]'),
      ('c','done','c@rig',NULL,'2026-01-02','closed','["instance:run_1","workflow-exception"]'),
      ('d','pending','d@rig',NULL,'2026-01-02','other','["instance:run_1"]'),
      ('n','in-progress','n@rig',NULL,NULL,NULL,'["instance:run_1","workflow-exception"]');`);
    expect(items.reviewWorkflowExceptionCandidates("run_1")).toEqual([
      { qitemId: "z", destinationSession: "a@rig", tier: null, createdAt: storedTimeOf("2026-01-01 10:00:00"), summary: null },
      { qitemId: "a", destinationSession: "b@rig", tier: "human-gate", createdAt: storedTimeOf("bad"), summary: "s" },
      { qitemId: "n", destinationSession: "n@rig", tier: null, createdAt: null, summary: null },
    ]);
  });
  it("propagates absent and malformed Queue stores", () => {
    const { db, items } = fixture();
    expect(() => items.reviewFrontierPacketOf(qitemId("p"))).toThrow();
    expect(() => items.reviewWorkflowExceptionCandidates("run")).toThrow();
    db.exec("CREATE TABLE queue_items (broken TEXT)");
    expect(() => items.reviewFrontierPacketOf(qitemId("p"))).toThrow();
    expect(() => items.reviewWorkflowExceptionCandidates("run")).toThrow();
  });
  it("keeps both workflow Queue reads out of the review gatherer", () => {
    const source = readFileSync(new URL("../src/domain/review/gather.ts", import.meta.url), "utf8");
    expect(source).not.toContain("FROM queue_items WHERE qitem_id = ?");
    expect(source).not.toContain("AND tags LIKE ? AND tags LIKE ?");
  });
  it("uses injected packet and exception facts for workflow output", () => {
    const { db, items } = fixture();
    db.exec(`CREATE TABLE workflow_instances (instance_id TEXT, workflow_name TEXT, status TEXT, current_step_id TEXT, current_frontier_json TEXT);
      INSERT INTO workflow_instances VALUES ('run','build','active','verify','["p"]');`);
    const packet = vi.spyOn(items, "reviewFrontierPacketOf").mockReturnValue({ qitemId: qitemId("p"), state: "done", destinationSession: "owner@rig", createdAt: storedTimeOf("2026-01-01T10:00:00Z"), claimedAt: null, closureRequiredAt: null });
    const candidates = vi.spyOn(items, "reviewWorkflowExceptionCandidates").mockReturnValue([
      { qitemId: qitemId("old"), destinationSession: "first@rig", tier: null, createdAt: storedTimeOf("2026-01-01T09:00:00Z"), summary: "old" },
      { qitemId: qitemId("new"), destinationSession: "human@host", tier: null, createdAt: storedTimeOf("2026-01-01T11:00:00Z"), summary: "new" },
    ]);
    const gatherer = new ReviewGatherer({ files: nodeReviewFiles, records: new SqliteReviewRecords(db), queueTransitions: new SqliteQueueTransitions(db), queueItems: items, indexer: unusedIndexer, actionQuestions: new SqliteMissionControlAuditSearch(db), repository: createNodeWorkspaceRepository(), clock: systemClock });
    const rows = gatherer["gatherWorkflowExceptions"]("2026-01-01T12:00:00Z");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ frontierRefsNonOpenPacket: true, openItem: { qitemId: "new", humanRouted: true, summary: "new" } });
    expect(packet).toHaveBeenCalledWith("p"); expect(candidates).toHaveBeenCalledWith("run");
    packet.mockImplementation(() => { db.prepare("SELECT * FROM queue_items").get(); return null; });
    expect(gatherer["gatherWorkflowExceptions"]("2026-01-01T12:00:00Z")).toEqual([]);
    packet.mockImplementation(() => { throw new Error("no such table: queue_items"); });
    expect(() => gatherer["gatherWorkflowExceptions"]("2026-01-01T12:00:00Z")).toThrow("no such table: queue_items");
    packet.mockImplementation(() => { throw new Error("broken Queue store"); });
    expect(() => gatherer["gatherWorkflowExceptions"]("2026-01-01T12:00:00Z")).toThrow("broken Queue store");
    packet.mockReturnValue(null); candidates.mockImplementation(() => { throw new Error("broken exception scan"); });
    expect(() => gatherer["gatherWorkflowExceptions"]("2026-01-01T12:00:00Z")).toThrow("broken exception scan");
  });

  it("keeps raw database access out of the review gatherer", () => {
    const source = readFileSync(new URL("../src/domain/review/gather.ts", import.meta.url), "utf8");
    expect(source).not.toContain("better-sqlite3");
  });

});
