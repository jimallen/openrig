import { afterEach, describe, expect, it } from "vitest";
import { timeTextOf } from "../src/domain/time-values.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteEdgGraphStore } from "../src/adapters/sqlite-edg-graph-store.js";
import { InMemoryEdgGraphStore } from "../src/domain/edg/in-memory-edg-graph-store.js";
import type { EdgGraphStore, StoredEdgGraph, StoredEdgExecution, StoredEdgCertificate } from "../src/domain/edg/edg-graph-store.js";
import { applyEdgSnapshot } from "../src/domain/edg/edg-snapshot-record.js";
import type { EdgGraphSnapshot } from "../src/domain/edg/edg-snapshot.js";
import { must } from "./helpers/must.js";

const graph: StoredEdgGraph = { graphId: "g", graphHash: "hash", scope: { kind: "in_seat" }, rigId: null, ownerSession: null, workflowInstanceId: null, rootQitemId: null, specJson: "{}", status: { kind: "active" }, codeMode: null, createdAt: timeTextOf("t1"), updatedAt: timeTextOf("t1") };
const running: StoredEdgExecution = { executionId: "e", graphId: "g", nodeId: "n", attempt: 1, status: { kind: "running" }, exitCode: null, stdoutTail: null, stderrTail: null, spillPath: null, receiptHash: "r", startedAt: timeTextOf("t1"), finishedAt: null };
const cert: StoredEdgCertificate = { certId: "c", graphId: "g", graphHash: "hash", nodeId: "n", predReceiptHashesJson: "[]", exactArgsHash: "a", receiptHash: "r", bypassedBoundary: { kind: "in_seat_turn" }, selectorKind: { kind: "jev" }, selectorTokens: { kind: "unmeasured" }, createdAt: timeTextOf("t1") };
const initial: EdgGraphSnapshot = { graph, executions: [running], certificates: [cert] };
const done: EdgGraphSnapshot = { ...initial, graph: { ...graph, status: { kind: "completed" }, updatedAt: timeTextOf("t2") }, executions: [{ ...running, status: { kind: "ok" }, exitCode: 0, finishedAt: timeTextOf("t2") }] };
const dbs: ReturnType<typeof createDb>[] = [];
afterEach(() => { dbs.splice(0).forEach(db => db.close()); });
function sqlite(): EdgGraphStore { const db = createDb(); dbs.push(db); migrate(db, ALL_MIGRATIONS); return new SqliteEdgGraphStore(db); }
for (const [name, make] of [["SQLite", sqlite], ["memory", () => new InMemoryEdgGraphStore()]] as const) {
  describe(`${name} atomic EDG record`, () => {
    it("replays exactly, advances running to complete, and ignores stale retries", () => {
      const s = make(); expect(s.recordSnapshot(initial).kind).toBe("recorded"); expect(s.recordSnapshot(initial).kind).toBe("replay");
      expect(s.recordSnapshot(done).kind).toBe("recorded"); expect(s.getGraph("g")?.status.kind).toBe("completed");
      expect(s.getExecution("e")?.status.kind).toBe("ok"); expect(s.recordSnapshot(initial).kind).toBe("stale");
      expect(s.getGraph("g")?.status.kind).toBe("completed"); expect(s.getExecution("e")?.status.kind).toBe("ok");
    });
    it("advances an active graph without a new execution and never replays it backward", () => {
      const s = make(); s.recordSnapshot(initial);
      const terminal: EdgGraphSnapshot = { ...initial, graph: { ...graph, status: { kind: "completed" } } };
      expect(s.recordSnapshot(terminal).kind).toBe("recorded");
      expect(s.getGraph("g")?.status.kind).toBe("completed");
      expect(s.recordSnapshot(initial).kind).toBe("stale");
      expect(s.getGraph("g")?.status.kind).toBe("completed");
    });
    it("rejects identity and terminal changes without writing later entries", () => {
      const s = make(); s.recordSnapshot(done);
      expect(s.recordSnapshot({ ...done, graph: { ...done.graph, graphHash: "other" } })).toEqual({ kind: "conflict", reason: "graph_identity" });
      expect(s.recordSnapshot({ ...done, executions: [{ ...must(done.executions[0]), nodeId: "other" }] }).kind).toBe("conflict");
      expect(s.recordSnapshot({ ...done, certificates: [{ ...cert, receiptHash: "other" }] }).kind).toBe("conflict");
      expect(s.recordSnapshot({ ...done, executions: [{ ...must(done.executions[0]), status: { kind: "failed" } }], certificates: [{ ...cert, certId: "new" }] }).kind).toBe("conflict");
      expect(s.listCertificates("g")).toEqual([cert]); expect(s.getExecution("e")?.status.kind).toBe("ok");
    });
    it("requires a higher attempt to resume a terminal graph", () => {
      const s = make(); s.recordSnapshot({ ...done, graph: { ...done.graph, status: { kind: "failed" } } });
      expect(s.recordSnapshot(initial).kind).toBe("stale"); expect(s.getGraph("g")?.status.kind).toBe("failed");
      expect(s.recordSnapshot({ ...initial, executions: [{ ...running, executionId: "e2" }] }).kind).toBe("conflict");
      expect(s.recordSnapshot({ ...done, graph: { ...done.graph, status: { kind: "failed" } }, executions: [{ ...running, executionId: "late" }] }).kind).toBe("conflict");
      expect(s.getExecution("late")).toBeNull();
      expect(s.recordSnapshot({ ...initial, executions: [{ ...running, executionId: "e2", attempt: 2 }, { ...running, executionId: "e3" }] }).kind).toBe("conflict");
      expect(s.getExecution("e2")).toBeNull();
      expect(s.recordSnapshot({ ...initial, executions: [{ ...running, executionId: "e2", attempt: 2 }] }).kind).toBe("recorded");
      expect(s.getGraph("g")?.status.kind).toBe("active");
    });
  });
}
for (const [name, make] of [["SQLite", sqlite], ["memory", () => new InMemoryEdgGraphStore()]] as const) {
  it(`${name} refuses graph id reuse with a different owner`, () => {
    const s = make();
    expect(s.recordSnapshot(initial).kind).toBe("recorded");
    expect(s.recordSnapshot({ ...initial, graph: { ...graph, ownerSession: "other-seat" } }).kind).toBe("conflict");
    expect(s.getGraph("g")?.ownerSession).toBeNull();
  });
}
it("resumes without spreading a long execution history onto the call stack", () => {
  class LongHistory extends InMemoryEdgGraphStore {
    override listExecutions(id: string): StoredEdgExecution[] {
      return id === "g" ? Array.from({ length: 200_000 }, () => running) : super.listExecutions(id);
    }
  }
  const s = new LongHistory();
  expect(s.recordSnapshot({ ...initial, graph: { ...graph, status: { kind: "failed" } } }).kind).toBe("recorded");
  expect(() => applyEdgSnapshot(s, { ...initial, executions: [{ ...running, executionId: "e2", attempt: 2 }] })).not.toThrow();
  expect(s.getGraph("g")?.status.kind).toBe("active");
});
it("rolls back earlier writes when SQLite refuses a later insert", () => {
  const db = createDb(); dbs.push(db); migrate(db, ALL_MIGRATIONS);
  db.exec("CREATE TRIGGER reject_cert BEFORE INSERT ON edg_substitution_certificates BEGIN SELECT RAISE(ABORT, 'fixture refusal'); END");
  const s = new SqliteEdgGraphStore(db);
  expect(() => s.recordSnapshot(initial)).toThrow("fixture refusal");
  expect(s.getGraph("g")).toBeNull(); expect(s.getExecution("e")).toBeNull(); expect(s.getCertificate("c")).toBeNull();
});
for (const [name, make] of [["SQLite", sqlite], ["memory", () => new InMemoryEdgGraphStore()]] as const) {
  it(`${name} does not write any part of a stale snapshot`, () => {
    const s = make();
    expect(s.recordSnapshot(done).kind).toBe("recorded");
    const mixed: EdgGraphSnapshot = { ...initial, executions: [running, { ...running, executionId: "new", attempt: 2 }] };
    expect(s.recordSnapshot(mixed).kind).toBe("stale");
    expect(s.getExecution("new")).toBeNull();
  });
}
for (const [name, make] of [["SQLite", sqlite], ["memory", () => new InMemoryEdgGraphStore()]] as const) {
  it(`${name} requires a higher attempt when an active graph repeats the same node`, () => {
    const s = make();
    expect(s.recordSnapshot(initial).kind).toBe("recorded");
    expect(s.recordSnapshot({ ...initial, executions: [running, { ...running, executionId: "same-attempt" }] }).kind).toBe("conflict");
    expect(s.getExecution("same-attempt")).toBeNull();
  });
}

for (const [name, make] of [["SQLite", sqlite], ["memory", () => new InMemoryEdgGraphStore()]] as const) {
  it.each([
    ["rigId", { rigId: "rig-other" }],
    ["ownerSession", { ownerSession: "other-seat" }],
    ["workflowInstanceId", { workflowInstanceId: "workflow-other" }],
    ["rootQitemId", { rootQitemId: "qitem-other" }],
    ["createdAt", { createdAt: timeTextOf("different") }],
  ])(`${name} refuses immutable graph identity change: %s`, (_field, changed) => {
    const s = make();
    expect(s.recordSnapshot(initial).kind).toBe("recorded");
    expect(s.recordSnapshot({ ...initial, graph: { ...graph, ...changed } })).toEqual({ kind: "conflict", reason: "graph_identity" });
    expect(s.getGraph("g")).toEqual(graph);
  });

  it(`${name} leaves graph, execution updates, inserts and certificates untouched for a stale snapshot`, () => {
    const s = make();
    const other = { ...running, executionId: "other", nodeId: "other" };
    expect(s.recordSnapshot({ ...done, executions: [must(done.executions[0]), other] }).kind).toBe("recorded");
    const before = { graph: s.getGraph("g"), executions: s.listExecutions("g"), certificates: s.listCertificates("g") };
    expect(s.recordSnapshot({ ...initial, executions: [running, { ...other, status: { kind: "ok" } }, { ...running, executionId: "new", attempt: 2 }], certificates: [cert, { ...cert, certId: "new-cert" }] }).kind).toBe("stale");
    expect({ graph: s.getGraph("g"), executions: s.listExecutions("g"), certificates: s.listCertificates("g") }).toEqual(before);
  });

  it(`${name} rejects duplicate node attempts in a new snapshot while allowing distinct nodes`, () => {
    const s = make();
    const duplicate = { ...running, executionId: "duplicate" };
    expect(s.recordSnapshot({ ...initial, executions: [running, duplicate] }).kind).toBe("conflict");
    expect(s.getGraph("g")).toBeNull();
    expect(s.recordSnapshot({ ...initial, executions: [running, { ...duplicate, nodeId: "other" }] }).kind).toBe("recorded");
    expect(s.listExecutions("g")).toHaveLength(2);
  });
}
