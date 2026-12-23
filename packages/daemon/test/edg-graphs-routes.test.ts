import { describe, expect, it } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { validateGraph } from "../src/domain/edg/edg-validator.js";
import type { EdgGraphSnapshotWire } from "../src/edg-surface.js";
import { GRAPH_BODY_MAX_BYTES } from "../src/routes/graph-snapshot-input.js";

const raw = { version: 1, graph_id: "g", nodes: [{ id: "n", kind: "exec", argv: ["true"] }] };
const checked = validateGraph(raw);
if (!checked.ok) throw new Error("fixture graph refused");
const time = "2026-12-15T00:00:00.000Z";
const graph: EdgGraphSnapshotWire["graph"] = { graphId: "g", graphHash: checked.spec.graphHash, scope: "in_seat", rigId: null,
  ownerSession: null, workflowInstanceId: null, rootQitemId: null, specJson: JSON.stringify(raw), status: "active", codeMode: null, createdAt: time, updatedAt: time };
const execution: EdgGraphSnapshotWire["executions"][number] = { executionId: "e", graphId: "g", nodeId: "n", attempt: 1, status: "running",
  exitCode: null, stdoutTail: "", stderrTail: "", spillPath: null, receiptHash: "a".repeat(64), startedAt: time, finishedAt: null };
const certificate: EdgGraphSnapshotWire["certificates"][number] = { certId: "b".repeat(64), graphId: "g", graphHash: checked.spec.graphHash,
  nodeId: "n", predReceiptHashesJson: "[]", exactArgsHash: "c".repeat(64), receiptHash: "a".repeat(64), bypassedBoundary: "in_seat_turn",
  selectorKind: "jev", selectorTokens: "unmeasured", createdAt: time };
const snapshot: EdgGraphSnapshotWire = { graph, executions: [execution], certificates: [certificate] };

describe("EDG graph HTTP routes", () => {
  it("refuses a replay that changes the graph owner", async () => {
    const db = createFullTestDb();
    try {
      const { app } = createTestApp(db);
      const post = (body: unknown) => app.request("/api/graphs/record", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      expect((await post(snapshot)).status).toBe(200);
      expect((await post({ ...snapshot, graph: { ...graph, ownerSession: "other-seat" } })).status).toBe(409);
    } finally { db.close(); }
  });
  it.each([
    ["rigId", { rigId: "rig-other" }],
    ["ownerSession", { ownerSession: "other-seat" }],
    ["workflowInstanceId", { workflowInstanceId: "workflow-other" }],
    ["rootQitemId", { rootQitemId: "qitem-other" }],
    ["createdAt", { createdAt: "2026-12-16T00:00:00.000Z" }],
  ])("returns 409 when a replay changes %s", async (_field, changed) => {
    const db = createFullTestDb();
    try {
      const { app } = createTestApp(db);
      const post = (body: unknown) => app.request("/api/graphs/record", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      expect((await post(snapshot)).status).toBe(200);
      expect((await post({ ...snapshot, graph: { ...graph, ...changed } })).status).toBe(409);
    } finally { db.close(); }
  });

  it("records, replays, reads and summarizes the production app", async () => {
    const db = createFullTestDb();
    try {
      const { app } = createTestApp(db);
      const post = (body: unknown) => app.request("/api/graphs/record", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const empty = await app.request("/api/graphs/summary");
      expect(empty.status).toBe(200);
      expect(await empty.json()).toEqual({
        graphs: 0,
        executions: 0,
        certificates: 0,
        fallbackGraphs: 0,
        guardMissFallbacks: 0,
        fallbacksByCause: {},
        resumes: 0,
        bypassesByBoundary: {},
        jevSelectorCalls: 0,
        jevSelectorTokens: { measured: 0, unmeasuredCalls: 0 },
        codeModeSessionFlagShare: null,
        codeModeShare: null,
        codeModeShareCoverage: { status: "complete", verifiedGraphs: 0, unverifiableGraphs: 0 },
        codeExec: { calls: 0, errors: 0, bridgeCalls: 0 },
        codeExecAvailability: "complete",
        codexNativeExec: null,
        codexNativeExecAvailability: "unavailable",
        codexRolloutUncoveredSeats: 0,
        claudeNativeRepl: null,
        claudeNativeReplAvailability: "unavailable",
        claudeTranscriptUncoveredSeats: 0,
        graphShape: { measuredGraphs: 0, unmeasuredGraphs: 0, singleNodeGraphs: 0, singleNodeGraphShare: null, avgNodesPerGraph: null },
        window: { since: null, until: null, windowHours: null },
        filters: { rig: null, seat: null, codeMode: null },
        byCodeMode: [],
        byRigSeat: [],
      });
      expect(await (await post(snapshot)).json()).toEqual({ ok: true, outcome: "recorded" });
      expect(await (await post(snapshot)).json()).toEqual({ ok: true, outcome: "replay" });
      const read = await app.request("/api/graphs/g"); expect(read.status).toBe(200);
      const wire = await read.json(); expect(wire).toEqual(snapshot);
      expect(await (await post(wire)).json()).toEqual({ ok: true, outcome: "replay" });
      expect(await (await app.request("/api/graphs/summary")).json()).toEqual({
        graphs: 1,
        executions: 1,
        certificates: 1,
        fallbackGraphs: 0,
        guardMissFallbacks: 0,
        fallbacksByCause: {},
        resumes: 0,
        bypassesByBoundary: { in_seat_turn: 1 },
        jevSelectorCalls: 1,
        jevSelectorTokens: { measured: 0, unmeasuredCalls: 1 },
        codeModeSessionFlagShare: 0,
        codeModeShare: 0,
        codeModeShareCoverage: { status: "complete", verifiedGraphs: 0, unverifiableGraphs: 0 },
        codeExec: { calls: 0, errors: 0, bridgeCalls: 0 },
        codeExecAvailability: "complete",
        codexNativeExec: null,
        codexNativeExecAvailability: "unavailable",
        codexRolloutUncoveredSeats: 0,
        claudeNativeRepl: null,
        claudeNativeReplAvailability: "unavailable",
        claudeTranscriptUncoveredSeats: 0,
        graphShape: { measuredGraphs: 1, unmeasuredGraphs: 0, singleNodeGraphs: 1, singleNodeGraphShare: 1, avgNodesPerGraph: 1 },
        window: { since: null, until: null, windowHours: null },
        filters: { rig: null, seat: null, codeMode: null },
        byCodeMode: [
          {
            codeMode: "unrecorded",
            graphs: 1,
            executions: 1,
            certificates: 1,
            fallbackGraphs: 0,
            guardMissFallbacks: 0,
            fallbacksByCause: {},
            resumes: 0,
            bypassesByBoundary: { in_seat_turn: 1 },
            jevSelectorCalls: 1,
            jevSelectorTokens: { measured: 0, unmeasuredCalls: 1 },
            graphShape: { measuredGraphs: 1, unmeasuredGraphs: 0, singleNodeGraphs: 1, singleNodeGraphShare: 1, avgNodesPerGraph: 1 },
          },
        ],
        byRigSeat: [
          {
            rigId: null,
            ownerSession: null,
            graphs: 1,
            executions: 1,
            certificates: 1,
            fallbackGraphs: 0,
            guardMissFallbacks: 0,
            fallbacksByCause: {},
            resumes: 0,
            bypassesByBoundary: { in_seat_turn: 1 },
            jevSelectorCalls: 1,
            jevSelectorTokens: { measured: 0, unmeasuredCalls: 1 },
            codeExec: { calls: 0, errors: 0, bridgeCalls: 0 },
            codexNativeExec: null,
            codexRolloutCoverage: null,
            claudeNativeRepl: null,
            claudeTranscriptCoverage: null,
            graphShape: { measuredGraphs: 1, unmeasuredGraphs: 0, singleNodeGraphs: 1, singleNodeGraphShare: 1, avgNodesPerGraph: 1 },
          },
        ],
      });
      expect((await app.request("/api/graphs/missing")).status).toBe(404);
      const completed: EdgGraphSnapshotWire = { ...snapshot, graph: { ...graph, status: "completed" }, executions: [{ ...execution, status: "ok", exitCode: 0, finishedAt: time }] };
      expect(await (await post(completed)).json()).toEqual({ ok: true, outcome: "recorded" });
      expect(await (await post(snapshot)).json()).toEqual({ ok: true, outcome: "stale" });
      expect(await (await app.request("/api/graphs/g")).json()).toMatchObject({ graph: { status: "completed" } });
      const conflict = await post({ ...completed, executions: [{ ...completed.executions[0], status: "failed" }] });
      expect(conflict.status).toBe(409);
      expect(await (await app.request("/api/graphs/g")).json()).toMatchObject({ executions: [{ status: "ok" }] });
    } finally { db.close(); }
  });
  it("returns conflict for changed identity and permits only higher-attempt resume", async () => {
    const db = createFullTestDb();
    try {
      const { app } = createTestApp(db);
      const post = (body: unknown) => app.request("/api/graphs/record", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const failed: EdgGraphSnapshotWire = { ...snapshot, graph: { ...graph, status: "failed" }, executions: [{ ...execution, status: "failed", exitCode: 1, finishedAt: time }] };
      expect((await post(failed)).status).toBe(200);
      const other = { ...raw, nodes: [{ id: "n", kind: "exec", argv: ["false"] }] };
      const otherChecked = validateGraph(other); if (!otherChecked.ok) throw new Error("fixture graph refused");
      expect((await post({ ...failed, graph: { ...failed.graph, graphHash: otherChecked.spec.graphHash, specJson: JSON.stringify(other) }, certificates: [] })).status).toBe(409);
      expect((await post({ ...failed, graph: { ...failed.graph, specJson: JSON.stringify(raw, null, 2) } })).status).toBe(409);
      expect((await post({ ...failed, graph: { ...failed.graph, scope: "workflow" } })).status).toBe(409);
      expect((await post({ ...failed, executions: [{ ...failed.executions[0], attempt: 2 }] })).status).toBe(409);
      expect((await post({ ...failed, certificates: [{ ...certificate, receiptHash: "d".repeat(64) }] })).status).toBe(409);
      expect((await post({ ...snapshot, executions: [{ ...execution, executionId: "e2" }] })).status).toBe(409);
      expect((await post({ ...snapshot, executions: [{ ...execution, executionId: "e2", attempt: 2 }] })).status).toBe(200);
      const read = await (await app.request("/api/graphs/g")).json();
      expect(read).toMatchObject({ graph: { status: "active" }, executions: [{ executionId: "e" }, { executionId: "e2" }] });
    } finally { db.close(); }
  });
  it("returns a sanitized error and rolls back a mid-snapshot failure", async () => {
    const db = createFullTestDb();
    try {
      db.exec("CREATE TRIGGER reject_cert BEFORE INSERT ON edg_substitution_certificates BEGIN SELECT RAISE(ABORT, 'fixture private detail'); END");
      const { app } = createTestApp(db);
      const response = await app.request("/api/graphs/record", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(snapshot) });
      expect(response.status).toBe(503);
      const body = await response.text(); expect(body).toContain("graphs_unavailable"); expect(body).not.toContain("fixture private detail");
      expect(await (await app.request("/api/graphs/summary")).json()).toMatchObject({ graphs: 0, executions: 0, certificates: 0 });
    } finally { db.close(); }
  });
  it("preserves the shared browser, peer and remote-host boundaries", async () => {
    const db = createFullTestDb();
    try {
      const { app } = createTestApp(db);
      const socket = (remoteAddress: string, localAddress: string) => ({ incoming: { socket: { remoteAddress, localAddress } }, outgoing: {} });
      const local = socket("127.0.0.1", "127.0.0.1");
      const outside = socket("192.168.1.20", "100.64.7.8");
      const tailnet = socket("100.64.0.9", "100.64.7.8");
      const body = JSON.stringify(snapshot);
      const init = { method: "POST", headers: { "content-type": "application/json" }, body };
      expect((await app.request("/api/graphs/summary", {}, outside)).status).toBe(403);
      expect((await app.request("/api/graphs/record", init, outside)).status).toBe(403);
      expect((await app.request("/api/graphs/record", { ...init, headers: { ...init.headers, "x-forwarded-for": "127.0.0.1" } }, local)).status).toBe(403);
      expect((await app.request("/api/graphs/record", { ...init, headers: { ...init.headers, host: "127.0.0.1:7433", origin: "http://evil.example" } }, local)).status).toBe(403);
      expect((await app.request("/api/graphs/record?host=some-other-host", init, local)).status).toBe(405);
      expect((await app.request("/api/graphs/summary?host=some-other-host", {}, local)).status).toBe(403);
      expect(await (await app.request("/api/graphs/summary")).json()).toMatchObject({ graphs: 0 });
      expect((await app.request("/api/graphs/record", init, tailnet)).status).toBe(200);
    } finally { db.close(); }
  });
  it("cuts off an oversized streamed body without buffering its remainder", async () => {
    const db = createFullTestDb();
    try {
      const { app } = createTestApp(db); let canceled = false;
      const body: ReadableStream<Uint8Array> = new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array(GRAPH_BODY_MAX_BYTES)); controller.enqueue(new Uint8Array(1)); },
        cancel() { canceled = true; },
      });
      const init = { method: "POST", body, duplex: "half" as const };
      const response = await app.request("/api/graphs/record", init);
      expect(response.status).toBe(413); expect(canceled).toBe(true);
      expect(await (await app.request("/api/graphs/summary")).json()).toMatchObject({ graphs: 0 });
    } finally { db.close(); }
  });
  it("refuses oversized bodies, tails, unknown fields and extra spec data without writes", async () => {
    const db = createFullTestDb();
    try {
      const { app } = createTestApp(db);
      const post = (body: unknown) => app.request("/api/graphs/record", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      expect((await post({ ...snapshot, extra: "secret" })).status).toBe(400);
      expect((await app.request("/api/graphs/record", { method: "POST", headers: { "content-length": String(GRAPH_BODY_MAX_BYTES + 1) }, body: "{}" })).status).toBe(413);
      expect((await post({ ...snapshot, executions: Array.from({ length: 1025 }, () => execution) })).status).toBe(400);
      expect((await post({ ...snapshot, certificates: Array.from({ length: 1025 }, () => certificate) })).status).toBe(400);
      expect((await post({ ...snapshot, executions: [{ ...execution, stdoutTail: "x".repeat(8193) }] })).status).toBe(400);
      expect((await post({ ...snapshot, executions: [{ ...execution, stderrTail: "😀".repeat(2049) }] })).status).toBe(400);
      expect((await post({ ...snapshot, graph: { ...graph, specJson: JSON.stringify({ ...raw, secret: "extra" }) } })).status).toBe(400);
      expect((await post({ data: "x".repeat(GRAPH_BODY_MAX_BYTES - 11) })).status).toBe(400);
      expect((await post({ data: "x".repeat(GRAPH_BODY_MAX_BYTES) })).status).toBe(413);
      expect(await (await app.request("/api/graphs/summary")).json()).toMatchObject({ graphs: 0 });
    } finally { db.close(); }
  });
});
