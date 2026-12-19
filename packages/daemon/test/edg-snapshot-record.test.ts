import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseInstant, timeTextOf } from "../src/domain/time-values.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteEdgGraphStore } from "../src/adapters/sqlite-edg-graph-store.js";
import { InMemoryEdgGraphStore } from "../src/domain/edg/in-memory-edg-graph-store.js";
import type { EdgGraphStore, StoredEdgGraph, StoredEdgExecution, StoredEdgCertificate } from "../src/domain/edg/edg-graph-store.js";
import { applyEdgSnapshot, GRAPH_SNAPSHOT_MAX_RECORDS, validateEdgSnapshot } from "../src/domain/edg/edg-snapshot-record.js";
import type { EdgGraphSnapshot } from "../src/domain/edg/edg-snapshot.js";
import { SELF_STEP_ID } from "../src/domain/edg/edg-types.js";
import { validateGraph } from "../src/domain/edg/edg-validator.js";
import { buildDeniedGuardedExecSnapshot, buildGuardedExecSnapshot } from "../src/domain/workflow/edg-workflow-executor.js";
import { must } from "./helpers/must.js";

const rawSpec = { version: 1, graph_id: "g", nodes: [{ id: "n", kind: "exec", argv: ["true"] }, { id: "other", kind: "exec", argv: ["true"] }] };
const checkedSpec = validateGraph(rawSpec);
if (!checkedSpec.ok) throw new Error("fixture spec refused");
const otherRawSpec = { version: 1, graph_id: "g", nodes: [{ id: "n", kind: "exec", argv: ["false"] }, { id: "other", kind: "exec", argv: ["true"] }] };
const otherCheckedSpec = validateGraph(otherRawSpec);
if (!otherCheckedSpec.ok) throw new Error("other fixture spec refused");
const HASH_R = "a".repeat(64);
const HASH_C = "b".repeat(64);
const HASH_A = "c".repeat(64);
const HASH_OTHER = "d".repeat(64);
const HASH_NEW_CERT = "e".repeat(64);

const graph: StoredEdgGraph = { graphId: "g", graphHash: checkedSpec.spec.graphHash, scope: { kind: "in_seat" }, rigId: null, ownerSession: null, workflowInstanceId: null, rootQitemId: null, specJson: JSON.stringify(rawSpec), status: { kind: "active" }, codeMode: null, createdAt: timeTextOf("t1"), updatedAt: timeTextOf("t1") };
const running: StoredEdgExecution = { executionId: "e", graphId: "g", nodeId: "n", attempt: 1, status: { kind: "running" }, exitCode: null, stdoutTail: null, stderrTail: null, spillPath: null, receiptHash: HASH_R, startedAt: timeTextOf("t1"), finishedAt: null };
const cert: StoredEdgCertificate = { certId: HASH_C, graphId: "g", graphHash: checkedSpec.spec.graphHash, nodeId: "n", predReceiptHashesJson: "[]", exactArgsHash: HASH_A, receiptHash: HASH_R, bypassedBoundary: { kind: "in_seat_turn" }, selectorKind: { kind: "jev" }, selectorTokens: { kind: "unmeasured" }, createdAt: timeTextOf("t1") };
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
      expect(s.recordSnapshot({ ...done, graph: { ...done.graph, graphHash: otherCheckedSpec.spec.graphHash, specJson: JSON.stringify(otherRawSpec) }, certificates: [] })).toEqual({ kind: "conflict", reason: "graph_identity" });
      expect(s.recordSnapshot({ ...done, executions: [{ ...must(done.executions[0]), nodeId: "other" }] }).kind).toBe("conflict");
      expect(s.recordSnapshot({ ...done, certificates: [{ ...cert, receiptHash: HASH_OTHER }] }).kind).toBe("conflict");
      expect(s.recordSnapshot({ ...done, executions: [{ ...must(done.executions[0]), status: { kind: "failed" } }], certificates: [{ ...cert, certId: HASH_NEW_CERT }] }).kind).toBe("conflict");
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
  expect(s.getGraph("g")).toBeNull(); expect(s.getExecution("e")).toBeNull(); expect(s.getCertificate(HASH_C)).toBeNull();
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
    expect(s.recordSnapshot({ ...initial, executions: [running, { ...other, status: { kind: "ok" } }, { ...running, executionId: "new", attempt: 2 }], certificates: [cert, { ...cert, certId: HASH_NEW_CERT }] }).kind).toBe("stale");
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

describe("F234: domain snapshot invariants enforced in applyEdgSnapshot / validateEdgSnapshot (zero HTTP)", () => {
  it.each<[string, EdgGraphSnapshot, string]>([
    ["invalid graphId pattern", { ...initial, graph: { ...graph, graphId: "bad graph id!" } }, "graph_id"],
    ["non-64-hex graphHash", { ...initial, graph: { ...graph, graphHash: "not-a-hash" } }, "graph_hash"],
    ["fallbackCause on active graph", { ...initial, graph: { ...graph, status: { kind: "active", cause: "guard_miss" } } }, "fallback_cause"],
    ["fallbackCause on completed graph", { ...initial, graph: { ...graph, status: { kind: "completed", cause: "guard_miss" } } }, "fallback_cause"],
    ["fallbackCause on failed graph", { ...initial, graph: { ...graph, status: { kind: "failed", cause: "guard_miss" } } }, "fallback_cause"],
    ["unparseable specJson", { ...initial, graph: { ...graph, specJson: "{not-json" } }, "spec_json"],
    ["invalid spec (extra unknown field)", { ...initial, graph: { ...graph, specJson: JSON.stringify({ ...rawSpec, secret: "extra" }) } }, "spec_invalid"],
    ["spec graph_id mismatch", { ...initial, graph: { ...graph, graphId: "g-other" }, executions: [], certificates: [] }, "spec_graph_id_mismatch"],
    ["spec graphHash mismatch", { ...initial, graph: { ...graph, graphHash: HASH_OTHER }, certificates: [] }, "spec_graph_hash_mismatch"],
    ["executions exceed GRAPH_SNAPSHOT_MAX_RECORDS", { ...initial, executions: Array.from({ length: GRAPH_SNAPSHOT_MAX_RECORDS + 1 }, () => running) }, "executions_limit"],
    ["certificates exceed GRAPH_SNAPSHOT_MAX_RECORDS", { ...initial, certificates: Array.from({ length: GRAPH_SNAPSHOT_MAX_RECORDS + 1 }, () => cert) }, "certificates_limit"],
    ["execution graphId mismatch", { ...initial, executions: [{ ...running, graphId: "other-g" }] }, "execution_graph_id"],
    ["execution unknown step nodeId", { ...initial, executions: [{ ...running, nodeId: "no-such-step" }] }, "execution_node_id"],
    ["execution attempt < 1", { ...initial, executions: [{ ...running, attempt: 0 }] }, "execution_attempt"],
    ["execution non-integer exitCode", { ...initial, executions: [{ ...running, exitCode: 1.5 }] }, "execution_exit_code"],
    ["execution stdoutTail > maxOutputBytes", { ...initial, executions: [{ ...running, stdoutTail: "x".repeat(8193) }] }, "execution_stdout_tail"],
    ["execution stderrTail > maxOutputBytes (UTF-8 multi-byte)", { ...initial, executions: [{ ...running, stderrTail: "😀".repeat(2049) }] }, "execution_stderr_tail"],
    ["execution non-64-hex receiptHash", { ...initial, executions: [{ ...running, receiptHash: "short" }] }, "execution_receipt_hash"],
    ["certificate graphHash mismatch", { ...initial, certificates: [{ ...cert, graphHash: HASH_OTHER }] }, "certificate_graph_mismatch"],
    ["certificate unknown step nodeId", { ...initial, certificates: [{ ...cert, nodeId: "no-such-step" }] }, "certificate_node_id"],
    ["certificate non-64-hex certId", { ...initial, certificates: [{ ...cert, certId: "short" }] }, "certificate_hash"],
    ["certificate non-64-hex exactArgsHash", { ...initial, certificates: [{ ...cert, exactArgsHash: "short" }] }, "certificate_hash"],
    ["certificate non-64-hex receiptHash", { ...initial, certificates: [{ ...cert, receiptHash: "short" }] }, "certificate_hash"],
    ["certificate negative selectorTokens", { ...initial, certificates: [{ ...cert, selectorTokens: { kind: "measured", value: -1 } }] }, "certificate_selector_tokens"],
    ["certificate non-JSON predReceiptHashesJson", { ...initial, certificates: [{ ...cert, predReceiptHashesJson: "not-json" }] }, "certificate_pred_hashes"],
    ["certificate non-array predReceiptHashesJson", { ...initial, certificates: [{ ...cert, predReceiptHashesJson: "{}" }] }, "certificate_pred_hashes"],
    ["certificate non-64-hex entry in predReceiptHashesJson", { ...initial, certificates: [{ ...cert, predReceiptHashesJson: JSON.stringify(["short"]) }] }, "certificate_pred_hashes"],
  ])("rejects %s with kind=invalid (%s) and writes nothing", (_label, badSnapshot, expectedReason) => {
    expect(validateEdgSnapshot(badSnapshot)).toEqual({ ok: false, reason: expectedReason });
    for (const make of [sqlite, () => new InMemoryEdgGraphStore()]) {
      const store = make();
      expect(store.recordSnapshot(badSnapshot)).toEqual({ kind: "invalid", reason: expectedReason });
      expect(store.listGraphs()).toEqual([]);
    }
  });

  it("admits exact maxOutputBytes UTF-8 tails, valid predReceiptHashesJson 64-hex array, and aborted_fallback with valid cause", () => {
    const validBoundary: EdgGraphSnapshot = {
      graph: { ...graph, status: { kind: "aborted_fallback", cause: "guard_miss" } },
      executions: [{ ...running, stdoutTail: "x".repeat(8192), stderrTail: "😀".repeat(2048) }],
      certificates: [{ ...cert, predReceiptHashesJson: JSON.stringify([HASH_OTHER]) }],
    };
    expect(validateEdgSnapshot(validBoundary)).toEqual({ ok: true });
    const store = new InMemoryEdgGraphStore();
    expect(store.recordSnapshot(validBoundary)).toEqual({ kind: "recorded" });
  });

  it("workflow guarded_exec snapshot builders (normal, invalid-env fallback, denied with invalid argv & huge reason) always satisfy domain invariants", () => {
    const at = parseInstant("2026-12-19T09:00:00.000Z");
    const pkt = qitemId("qitem-20261219090000-aaaaaaaa");
    const store = new InMemoryEdgGraphStore();

    const normal = buildGuardedExecSnapshot({
      graphId: "wf-normal-1",
      instanceId: "inst-1",
      packetId: pkt,
      stepId: "verify_step",
      rigId: "openrig",
      resolvedArgv: ["/bin/echo", "ok"],
      allowedEnvKeys: ["PATH"],
      timeoutMs: 5000,
      receipt: {
        stepId: SELF_STEP_ID,
        attempt: 1,
        outcome: { kind: "exited", code: 0 },
        stdoutTail: "x".repeat(12_000),
        stderrTail: "😀".repeat(3_000),
        stdoutComplete: false,
        stderrComplete: false,
      },
      spillPath: "/tmp/spill",
      startedAt: at,
      finishedAt: at,
    });
    expect(store.recordSnapshot(normal.snapshot)).toEqual({ kind: "recorded" });
    expect(store.listExecutions("wf-normal-1")[0]?.nodeId).toBe("verify_step");
    expect(store.listCertificates("wf-normal-1")[0]?.nodeId).toBe("verify_step");

    const invalidEnvFallback = buildGuardedExecSnapshot({
      graphId: "wf-fallback-1",
      instanceId: "inst-1",
      packetId: pkt,
      stepId: "verify_step",
      rigId: "openrig",
      resolvedArgv: ["/bin/echo", "ok"],
      allowedEnvKeys: ["bad-env-key!"],
      timeoutMs: 5000,
      receipt: {
        stepId: SELF_STEP_ID,
        attempt: 1,
        outcome: { kind: "exited", code: 0 },
        stdoutTail: "ok",
        stderrTail: "",
        stdoutComplete: true,
        stderrComplete: true,
      },
      spillPath: "/tmp/spill",
      startedAt: at,
      finishedAt: at,
    });
    expect(invalidEnvFallback.certId).toBeNull();
    expect(store.recordSnapshot(invalidEnvFallback.snapshot)).toEqual({ kind: "recorded" });

    const denied = buildDeniedGuardedExecSnapshot({
      graphId: "wf-denied-1",
      instanceId: "inst-1",
      packetId: pkt,
      stepId: "verify_step",
      rigId: "openrig",
      argv: [],
      denialCode: "policy_denied",
      denialReason: "denied ".repeat(3000),
      at,
    });
    expect(store.recordSnapshot(denied)).toEqual({ kind: "recorded" });
  });

  it("routes/graph-snapshot-input.ts is a thin wire decoder with zero moved domain invariant checks", () => {
    const routePath = resolve(import.meta.dirname, "../src/routes/graph-snapshot-input.ts");
    const source = readFileSync(routePath, "utf8");
    expect(source).not.toContain("validateGraph");
    expect(source).not.toContain("GRAPH_ID_PATTERN");
    expect(source).not.toContain("STEP_ID_PATTERN");
    expect(source).not.toContain("maxOutputBytes");
    expect(source).not.toContain('kind !== "aborted_fallback"');
  });
});
