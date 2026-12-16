import { parseInstant, timeTextOf } from "../src/domain/time-values.js";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteEdgGraphStore } from "../src/adapters/sqlite-edg-graph-store.js";
import { InMemoryEdgGraphStore } from "../src/domain/edg/in-memory-edg-graph-store.js";
import { storedEdgCertificateOf, type EdgGraphStore, type StoredEdgGraph, type StoredEdgExecution, type StoredEdgCertificate } from "../src/domain/edg/edg-graph-store.js";

import { certificateFor } from "../src/domain/edg/edg-certificate.js";
import { validateGraph } from "../src/domain/edg/edg-validator.js";

const graph: StoredEdgGraph = { graphId: "g", graphHash: "hash", scope: { kind: "in_seat" }, rigId: null, ownerSession: "seat", workflowInstanceId: null, rootQitemId: null, specJson: "{}", status: { kind: "active" }, codeMode: null, createdAt: timeTextOf("t1"), updatedAt: timeTextOf("t2") };
const execution: StoredEdgExecution = { executionId: "e", graphId: "g", nodeId: "n", attempt: 1, status: { kind: "ok" }, exitCode: 0, stdoutTail: "out", stderrTail: "", spillPath: null, receiptHash: "r", startedAt: timeTextOf("t1"), finishedAt: timeTextOf("t2") };
const certificate: StoredEdgCertificate = { certId: "c", graphId: "g", graphHash: "hash", nodeId: "n", predReceiptHashesJson: "[]", exactArgsHash: "args", receiptHash: "r", bypassedBoundary: { kind: "in_seat_turn" }, selectorKind: { kind: "deterministic" }, selectorTokens: { kind: "measured", value: 2 }, createdAt: timeTextOf("t2") };
const dbs: ReturnType<typeof createDb>[] = [];
afterEach(() => { dbs.splice(0).forEach(db => db.close()); });
function sqlite() { const db = createDb(); dbs.push(db); migrate(db, ALL_MIGRATIONS); return { db, store: new SqliteEdgGraphStore(db) }; }
function roundTrip(store: EdgGraphStore) {
  expect(store.getGraph("missing")).toBeNull();
  expect(store.listGraphs()).toEqual([]);
  store.insertGraph(graph); store.insertExecution(execution); store.insertCertificate(certificate);
  expect(store.getGraph("g")).toEqual(graph);
  expect(store.listGraphs()).toEqual([graph]);
  expect(store.updateGraphStatus("missing", { kind: "completed" }, timeTextOf("t3"))).toBe(false);
  expect(store.updateGraphStatus("g", { kind: "completed" }, timeTextOf("t3"))).toBe(true);
  expect(store.getGraph("g")).toEqual({ ...graph, status: { kind: "completed" }, updatedAt: timeTextOf("t3") });
  expect(store.listExecutions("g")).toEqual([execution]);
  expect(store.updateExecution({ ...execution, executionId: "missing" })).toBe(false);
  expect(store.updateExecution({ ...execution, graphId: "other" })).toBe(false);
  const failed: StoredEdgExecution = { ...execution, status: { kind: "failed" }, exitCode: 1 };
  expect(store.updateExecution(failed)).toBe(true);
  expect(store.listExecutions("g")).toEqual([failed]);
  expect(store.listCertificates("g")).toEqual([certificate]);
  expect(store.listExecutions("other")).toEqual([]);
  expect(store.listCertificates("other")).toEqual([]);
  expect(() => { store.insertGraph(graph); }).toThrow();
  expect(() => { store.insertExecution({ ...execution, executionId: "other", graphId: "missing" }); }).toThrow();
  expect(() => { store.insertCertificate({ ...certificate, certId: "other", graphId: "missing" }); }).toThrow();
}
describe("EDG graph storage", () => {
  it("round-trips through SQLite", () => { roundTrip(sqlite().store); });
  it("round-trips through the in-memory fake", () => { roundTrip(new InMemoryEdgGraphStore()); });
  it.each(["in_seat", "workflow", "queue_continuation"] as const)("reads scope %s", kind => {
    const { store } = sqlite(); store.insertGraph({ ...graph, scope: { kind } });
    expect(store.getGraph("g")?.scope).toEqual({ kind });
  });
  it.each(["active", "completed", "aborted_fallback", "failed"] as const)("reads graph status %s", kind => {
    const { store } = sqlite(); store.insertGraph({ ...graph, status: { kind } });
    expect(store.getGraph("g")?.status).toEqual({ kind });
  });
  it.each(["running", "ok", "failed", "skipped", "timeout"] as const)("reads execution status %s", kind => {
    const { store } = sqlite(); store.insertGraph(graph); store.insertExecution({ ...execution, status: { kind } });
    expect(store.listExecutions("g")[0]?.status).toEqual({ kind });
  });
  it.each([1.5, 9007199254740992, "bad", Buffer.from("2")])("refuses malformed stored attempts: %s", value => {
    const { db, store } = sqlite(); store.insertGraph(graph); store.insertExecution(execution);
    db.prepare("UPDATE edg_node_executions SET attempt = ? WHERE execution_id = 'e'").run(value);
    expect(() => store.listExecutions("g")).toThrow("invalid stored EDG attempt");
  });
  it.each([1.5, 9007199254740992, "bad", Buffer.from("2")])("refuses malformed stored exit codes: %s", value => {
    const { db, store } = sqlite(); store.insertGraph(graph); store.insertExecution(execution);
    db.prepare("UPDATE edg_node_executions SET exit_code = ? WHERE execution_id = 'e'").run(value);
    expect(() => store.listExecutions("g")).toThrow("invalid stored EDG exit_code");
  });
  it.each(["in_seat_turn", "daemon_workflow_step", "seat_wakeup"] as const)("reads bypass boundary %s", kind => {
    const { store } = sqlite(); store.insertGraph(graph); store.insertCertificate({ ...certificate, bypassedBoundary: { kind } });
    expect(() => store.listCertificates("g")).not.toThrow();
    expect(store.listCertificates("g")[0]?.bypassedBoundary).toEqual({ kind });
  });
  it.each(["deterministic", "jev"] as const)("reads selector kind %s", kind => {
    const { store } = sqlite(); store.insertGraph(graph); store.insertCertificate({ ...certificate, selectorKind: { kind } });
    expect(() => store.listCertificates("g")).not.toThrow();
    expect(store.listCertificates("g")[0]?.selectorKind).toEqual({ kind });
  });
  it("refuses unknown stored bypass boundaries and selector kinds", () => {
    const { db, store } = sqlite(); store.insertGraph(graph); store.insertCertificate(certificate);
    db.prepare("UPDATE edg_substitution_certificates SET bypassed_boundary = 'other'").run();
    expect(() => store.listCertificates("g")).toThrow("invalid stored EDG bypassed_boundary");
    db.prepare("UPDATE edg_substitution_certificates SET bypassed_boundary = 'in_seat_turn', selector_kind = 'other'").run();
    expect(() => store.listCertificates("g")).toThrow("invalid stored EDG selector_kind");
  });
  it.each([1.5, 9007199254740992, "bad", Buffer.from("2")])("refuses malformed selector tokens: %s", value => {
    const { db, store } = sqlite(); store.insertGraph(graph); store.insertCertificate(certificate);
    db.prepare("UPDATE edg_substitution_certificates SET selector_tokens = ? WHERE cert_id = 'c'").run(value);
    expect(() => store.listCertificates("g")).toThrow("invalid stored EDG selector_tokens");
  });
  it("round-trips an actual Jev certificate as unmeasured and deterministic zero as zero", () => {
    const checked = validateGraph({ version: 1, graph_id: "g", nodes: [{ id: "n", kind: "exec", argv: ["true"] }] });
    if (!checked.ok || !checked.spec.graphId || !checked.spec.steps[0]) throw new Error("fixture graph refused");
    const step = checked.spec.steps[0];
    const common = { graphId: checked.spec.graphId, graphHash: checked.spec.graphHash, step, attempt: 1,
      receipt: { stepId: step.id, attempt: 1, outcome: { kind: "exited" as const, code: 0 }, stdoutTail: "", stderrTail: "", stdoutComplete: true, stderrComplete: true },
      predecessorReceipts: [], createdAt: parseInstant("2026-12-15T00:00:00.000Z") };
    const jev = certificateFor({ ...common, selectorKind: "jev" });
    const deterministic = certificateFor({ ...common, selectorKind: "deterministic" });
    const { db, store } = sqlite(); store.insertGraph(graph);
    store.insertCertificate(storedEdgCertificateOf(jev)); store.insertCertificate(storedEdgCertificateOf(deterministic));
    expect(store.listCertificates("g").map(c => c.selectorTokens)).toEqual([{ kind: "unmeasured" }, { kind: "measured", value: 0 }]);
    expect(db.prepare("SELECT selector_tokens FROM edg_substitution_certificates ORDER BY rowid").all()).toEqual([{ selector_tokens: null }, { selector_tokens: 0 }]);
  });
  it("keeps Jev's unmeasured token count distinct from measured zero", () => {
    const { db, store } = sqlite(); store.insertGraph(graph); store.insertCertificate(certificate);
    db.prepare("UPDATE edg_substitution_certificates SET selector_tokens = NULL, selector_kind = 'jev' WHERE cert_id = 'c'").run();
    expect(store.listCertificates("g")[0]?.selectorTokens).toEqual({ kind: "unmeasured" });
    db.prepare("UPDATE edg_substitution_certificates SET selector_tokens = 0 WHERE cert_id = 'c'").run();
    expect(store.listCertificates("g")[0]?.selectorTokens).toEqual({ kind: "measured", value: 0 });
  });
  it("refuses unknown graph and execution statuses", () => {
    const { db, store } = sqlite(); store.insertGraph(graph); store.insertExecution(execution);
    db.prepare("UPDATE edg_graphs SET status = 'bad'").run();
    expect(() => store.getGraph("g")).toThrow("invalid stored EDG status");
    db.prepare("UPDATE edg_node_executions SET status = 'bad'").run();
    expect(() => store.listExecutions("g")).toThrow("invalid stored EDG status");
  });
  it("refuses malformed statuses and token counts", () => {
    const { db, store } = sqlite(); store.insertGraph(graph); store.insertCertificate(certificate);
    db.prepare("UPDATE edg_graphs SET scope = 'bad'").run();
    expect(() => store.getGraph("g")).toThrow("invalid stored EDG scope");
    db.prepare("UPDATE edg_substitution_certificates SET selector_tokens = 'bad'").run();
    expect(() => store.listCertificates("g")).toThrow("invalid stored EDG selector_tokens");
  });
});
