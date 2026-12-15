import { describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { qitemId } from "../src/domain/qitem-id.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { bindSqliteConnection } from "../src/adapters/sqlite-connection-identity.js";
import { archiveAgedTerminalTransitions, countArchivableTransitions } from "../src/adapters/sqlite-storage-retention.js";

function fixture(): Database.Database {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE queue_items (qitem_id TEXT, state TEXT);
    CREATE TABLE queue_transitions (transition_id INTEGER, qitem_id TEXT, ts TEXT);
    CREATE TABLE workflow_instances (status TEXT, current_frontier_json TEXT);`);
  return db;
}

describe("Queue retention reads", () => {
  // workspaces-pocg.34 F615: the store reports which workflow instances hold each candidate; the queue domain decides which are live.
  it("streams old terminal candidates with their complete trails and the statuses of the workflow instances holding them", () => {
    const db = fixture();
    db.exec(`INSERT INTO queue_items VALUES ('a','done'),('b','handed-off'),('c','pending'),('d','done'),('e','done');
      INSERT INTO queue_transitions VALUES (1,'a','2020-01-01'),(2,'a','2020-01-02'),(3,'b','2020-01-03'),(4,'c','2020-01-01'),(5,'d','2020-01-01'),(6,'e','2026-07-01');
      INSERT INTO workflow_instances VALUES ('active','["b"]'),('done','["d"]');`);
    const port = new SqliteQueueTransitions(db);
    const iterator = port.retentionCandidates(["done", "handed-off"], "2026-01-02")[Symbol.iterator]();
    expect(iterator.next().value).toEqual({ qitemId: "a", trail: [[1, "2020-01-01"], [2, "2020-01-02"]], frontierHolderStatuses: [] });
    expect(() => db.prepare("INSERT INTO queue_items VALUES ('x','done')").run()).toThrow();
    expect(iterator.return?.()).toBeDefined();
    expect(() => db.prepare("INSERT INTO queue_items VALUES ('x','done')").run()).not.toThrow();
    expect(Array.from(port.retentionCandidates(["done", "handed-off"], "2026-01-02")).map(x => [x.qitemId, x.frontierHolderStatuses]))
      .toEqual([["a", []], ["b", ["active"]], ["d", ["done"]]]);
    expect([port.isLiveWorkflowStatus("active"), port.isLiveWorkflowStatus("waiting"), port.isLiveWorkflowStatus("completed")]).toEqual([true, true, false]);
    expect(port.retentionTransitionCount()).toBe(6);
    db.close();
  });

  it("uses supplied Queue facts for would-archive totals and rejects a different connection", () => {
    const db = fixture();
    const reader = {
      retentionTransitionCount: () => 7,
      retentionCandidates: function* () { yield { qitemId: qitemId("q"), trail: [[1, "2020-01-01T00:00:00.000Z"], [2, "broken"]] as [number, string][], frontierHolderStatuses: [] }; },
      isLiveWorkflowStatus: () => false,
    };
    bindSqliteConnection(reader, db);
    expect(countArchivableTransitions(db, { nowIso: "2026-07-08T00:00:00.000Z" }, reader)).toMatchObject({ total: 7, stale: 0 });
    expect(() => countArchivableTransitions(db, { nowIso: "2026-07-08T00:00:00.000Z" }, { ...reader })).toThrow();
    const other = fixture();
    const foreign = { ...reader };
    bindSqliteConnection(foreign, other);
    expect(() => countArchivableTransitions(db, { nowIso: "2026-07-08T00:00:00.000Z" }, foreign)).toThrow();
    other.close();
    db.close();
  });

  it("archives only the injected candidates and refuses a different connection before writes", () => {
    const db = fixture();
    db.exec(`ALTER TABLE queue_transitions ADD COLUMN state TEXT;
      ALTER TABLE queue_transitions ADD COLUMN transition_note TEXT;
      ALTER TABLE queue_transitions ADD COLUMN actor_session TEXT;
      ALTER TABLE queue_transitions ADD COLUMN closure_reason TEXT;
      ALTER TABLE queue_transitions ADD COLUMN closure_target TEXT;
      CREATE TABLE queue_transitions_archive (transition_id INTEGER, qitem_id TEXT, ts TEXT, state TEXT,
        transition_note TEXT, actor_session TEXT, closure_reason TEXT, closure_target TEXT, archived_at TEXT);
      INSERT INTO queue_items VALUES ('a','done'),('b','done');
      INSERT INTO queue_transitions (transition_id,qitem_id,ts) VALUES (1,'a','2020-01-01T00:00:00.000Z'),(2,'b','2020-01-01T00:00:00.000Z');`);
    const store = new SqliteQueueTransitions(db);
    const writer = vi.spyOn(store, "archiveSelected");
    const reader = {
      retentionTransitionCount: () => 2,
      retentionCandidates: function* () { yield { qitemId: qitemId("b"), trail: [[2, "2020-01-01T00:00:00.000Z"]] as [number, string][], frontierHolderStatuses: [] }; },
      isLiveWorkflowStatus: () => false,
      archiveSelected: (...args: Parameters<SqliteQueueTransitions["archiveSelected"]>) => store.archiveSelected(...args),
    };
    bindSqliteConnection(reader, db);
    const options = { nowIso: "2026-07-08T00:00:00.000Z" };
    expect(() => archiveAgedTerminalTransitions(db, options, { ...reader })).toThrow();
    const other = fixture();
    const foreign = { ...reader };
    bindSqliteConnection(foreign, other);
    expect(() => archiveAgedTerminalTransitions(db, options, foreign)).toThrow();
    other.close();
    expect(writer).not.toHaveBeenCalled();
    expect(archiveAgedTerminalTransitions(db, options, reader)).toEqual({ archivedQitems: 1, archivedRows: 1 });
    expect(writer).toHaveBeenCalledWith([qitemId("b")], options.nowIso);
    expect(db.prepare("SELECT qitem_id FROM queue_transitions_archive").all()).toEqual([{ qitem_id: "b" }]);
    expect(db.prepare("SELECT qitem_id FROM queue_transitions").all()).toEqual([{ qitem_id: "a" }]);
    db.close();
  });

  it("checks the candidate store even when the requested batch is zero", () => {
    const db = fixture();
    const reader = new SqliteQueueTransitions(db);
    db.exec("DROP TABLE workflow_instances");
    expect(() => archiveAgedTerminalTransitions(db, { nowIso: "2026-07-08T00:00:00.000Z", batchSize: 0 }, reader)).toThrow();
    db.close();
  });

  it("keeps retention candidate and total SQL out of the domain", () => {
    const source = readFileSync(new URL("../src/domain/queue/queue-retention.ts", import.meta.url), "utf8");
    expect(source).not.toContain("function archiveCandidatesSql");
    expect(source).not.toContain("SELECT count(*) AS total FROM queue_transitions");
  });
});
