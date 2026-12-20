/**
 * workspaces-vf4pb.2:
 * 1. Real `openrig_code_exec` invocations (calls, errors, bridge_calls) recorded separately
 *    from `sessions.code_mode`; `codeModeShare` MUST NOT read 1.0 (100%) with zero real calls.
 * 2. Graph shape reported in `GET /api/graphs/summary`, `GET /api/graphs`, & `rig usage edg`:
 *    `singleNodeGraphs`, `singleNodeGraphShare`, `avgNodesPerGraph` (top-level, byCodeMode, byRigSeat).
 * 3. Vacuity notice in `rig health` (`GET /api/health`) when running Code Mode seats burn tokens
 *    over a window with zero real `openrig_code_exec` calls (clears on real call; no false positive on Claude/stopped/non-CM).
 * 4. Best-effort `reportCodeModeExecInvocation` adapter never throws and forwards seat token + bridgeCalls.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { graphNodeCountOf, summarizeEdgGraphs, validateGraph } from "../src/domain/edg/ports.js";
import { InMemoryEdgGraphStore } from "../src/domain/edg/in-memory-edg-graph-store.js";
import {
  InMemoryCodeModeExecStore,
  parseCodexRolloutExecCells,
} from "../src/domain/code-mode-exec/ports.js";
import { evaluateCodeModeVacuity } from "../src/domain/code-mode-vacuity-health.js";
import { SqliteUsageSamples } from "../src/adapters/sqlite-usage-samples.js";
import {
  codeModeTelemetryContextFromEnv,
  reportCodeModeExecInvocation,
  type ReportCodeModeExecInput,
} from "../src/adapters/code-mode-telemetry-reporter.js";
import { CodexRolloutExecCellsReader } from "../src/adapters/codex-rollout-exec-cells.js";
import { NodeCodeModeExecutor } from "../src/adapters/code-mode-executor.js";
import { handleCodeModeMcpMessage } from "../src/adapters/code-mode-mcp-server.js";
import { parseInstant, timeTextOf } from "../src/domain/time-values.js";
import { SqliteEdgGraphStore } from "../src/adapters/sqlite-edg-graph-store.js";
import { SqliteCodeModeExecStore } from "../src/adapters/sqlite-code-mode-exec-store.js";
import { graphRoutes } from "../src/routes/graphs.js";
import { Hono } from "hono";

function buildSpec(graphId: string, nodeCount: number): { specJson: string; graphHash: string } {
  const nodes = Array.from({ length: nodeCount }, (_, idx) => ({
    id: `step${String(idx + 1)}`,
    kind: "exec" as const,
    argv: ["echo", `n${String(idx + 1)}`],
    ...(idx > 0 ? { depends_on: [`step${String(idx)}`], guard: { op: "exit_code" as const, node: `step${String(idx)}`, eq: 0 } } : {}),
  }));
  const raw = { version: 1, graph_id: graphId, nodes };
  const checked = validateGraph(raw);
  if (!checked.ok) throw new Error(`invalid fixture graph: ${JSON.stringify(checked.refusals)}`);
  return { specJson: JSON.stringify(raw), graphHash: checked.spec.graphHash };
}

function wireGraph(opts: {
  graphId: string;
  rigId: string;
  ownerSession: string;
  nodeCount: number;
  codeMode?: boolean;
  createdAt: string;
}): Record<string, unknown> {
  const { specJson, graphHash } = buildSpec(opts.graphId, opts.nodeCount);
  return {
    graph: {
      graphId: opts.graphId,
      graphHash,
      scope: "in_seat",
      rigId: opts.rigId,
      ownerSession: opts.ownerSession,
      workflowInstanceId: null,
      rootQitemId: null,
      specJson,
      status: "completed",
      ...(opts.codeMode !== undefined ? { codeMode: opts.codeMode } : {}),
      createdAt: opts.createdAt,
      updatedAt: opts.createdAt,
    },
    executions: [
      {
        executionId: `${opts.graphId}:step1:1`,
        graphId: opts.graphId,
        nodeId: "step1",
        attempt: 1,
        status: "ok",
        exitCode: 0,
        stdoutTail: "",
        stderrTail: "",
        spillPath: null,
        receiptHash: "a".repeat(64),
        startedAt: opts.createdAt,
        finishedAt: opts.createdAt,
      },
    ],
    certificates: [],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

describe("workspaces-vf4pb.2 — truthful code_mode_share, real openrig_code_exec counts, graph shape, and vacuity notice", () => {
  it("POST /api/graphs/code-exec records real invocations (calls, errors, bridge_calls) separately and idempotently", async () => {
    const db = createFullTestDb();
    try {
      const { app } = createTestApp(db);
      const r1 = await app.request("/api/graphs/code-exec", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          invocationId: "inv-1",
          ownerSession: "build-impl2@openrig",
          runtime: "codex",
          ok: true,
          bridgeCalls: 4,
          durationMs: 120,
          createdAt: "2026-12-19T14:00:00.000Z",
        }),
      });
      expect(r1.status).toBe(200);
      expect(await r1.json()).toEqual({ ok: true, outcome: "inserted", invocationId: "inv-1" });

      const r1Dup = await app.request("/api/graphs/code-exec", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          invocationId: "inv-1",
          ownerSession: "build-impl2@openrig",
          runtime: "codex",
          ok: true,
          bridgeCalls: 4,
          durationMs: 120,
          createdAt: "2026-12-19T14:00:00.000Z",
        }),
      });
      expect(r1Dup.status).toBe(200);
      expect(await r1Dup.json()).toEqual({ ok: true, outcome: "duplicate", invocationId: "inv-1" });

      const r2 = await app.request("/api/graphs/code-exec", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          invocationId: "inv-2",
          ownerSession: "build-impl2@openrig",
          runtime: "codex",
          ok: false,
          errorCode: "timeout",
          bridgeCalls: 1,
          durationMs: 10000,
          createdAt: "2026-12-19T14:05:00.000Z",
        }),
      });
      expect(r2.status).toBe(200);

      // Even with 0 EDG graphs, real openrig_code_exec calls are reported under rig=openrig.
      const sumRes = await app.request("/api/graphs/summary?rig=openrig");
      expect(sumRes.status).toBe(200);
      const body: unknown = await sumRes.json();
      expect(isRecord(body)).toBe(true);
      if (!isRecord(body)) return;
      expect(body["graphs"]).toBe(0);
      expect(body["codeModeShare"]).toBeNull();
      expect(body["codeModeSessionFlagShare"]).toBeNull();
      expect(body["codeExec"]).toEqual({ calls: 2, errors: 1, bridgeCalls: 5 });
      const byRigSeat = Array.isArray(body["byRigSeat"]) ? body["byRigSeat"] : [];
      expect(byRigSeat).toHaveLength(1);
      expect(byRigSeat[0]).toMatchObject({
        rigId: "openrig",
        ownerSession: "build-impl2@openrig",
        graphs: 0,
        codeExec: { calls: 2, errors: 1, bridgeCalls: 5 },
      });
    } finally {
      db.close();
    }
  });

  it("POST /api/graphs/code-exec rejects malformed inputs (400) and oversized bodies (413)", async () => {
    const db = createFullTestDb();
    try {
      const { app } = createTestApp(db);
      for (const payload of [
        { ownerSession: "a@r" }, // missing boolean ok
        { ok: true, bridgeCalls: -1 },
        { ok: true, bridgeCalls: 1.5 },
        { ok: true, toolName: "bash" },
        { ok: true, createdAt: "not-a-timestamp" },
      ]) {
        const res = await app.request("/api/graphs/code-exec", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        expect(res.status).toBe(400);
      }
      const huge = await app.request("/api/graphs/code-exec", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ok: true, ownerSession: "x".repeat(70_000) }),
      });
      expect(huge.status).toBe(413);
    } finally {
      db.close();
    }
  });

  it("codeModeShare MUST NOT read 1.0 (100%) when graphs have sessions.code_mode=1 but 0 real openrig_code_exec calls, and reflects partial real seat adoption honestly", async () => {
    const db = createFullTestDb();
    try {
      const app = new Hono();
      app.route(
        "/api/graphs",
        graphRoutes(new SqliteEdgGraphStore(db), {
          clock: { now: () => parseInstant("2026-12-19T15:00:00.000Z") },
          codeExecStore: new SqliteCodeModeExecStore(db),
        }),
      );

      for (const [id, seat] of [
        ["g-seat-a-1", "build-impl2@openrig"],
        ["g-seat-b-1", "build-impl3@openrig"],
      ] as const) {
        const rec = await app.request("/api/graphs/record", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(wireGraph({
            graphId: id,
            rigId: "openrig",
            ownerSession: seat,
            nodeCount: 1,
            codeMode: true,
            createdAt: "2026-12-19T14:30:00.000Z",
          })),
        });
        expect(rec.status).toBe(200);
      }

      // 0 real openrig_code_exec calls -> flag share is 1.0, honest codeModeShare is 0.
      const zeroRes = await app.request("/api/graphs/summary?window_hours=1");
      expect(zeroRes.status).toBe(200);
      const zeroBody: unknown = await zeroRes.json();
      expect(isRecord(zeroBody)).toBe(true);
      if (!isRecord(zeroBody)) return;
      expect(zeroBody["codeModeSessionFlagShare"]).toBe(1);
      expect(zeroBody["codeModeShare"]).toBe(0);
      expect(zeroBody["codeExec"]).toEqual({ calls: 0, errors: 0, bridgeCalls: 0 });

      // Now only build-impl2@openrig executes a real openrig_code_exec call inside the window.
      const execRes = await app.request("/api/graphs/code-exec", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          invocationId: "inv-real-1",
          ownerSession: "build-impl2@openrig",
          runtime: "codex",
          ok: true,
          bridgeCalls: 3,
          durationMs: 85,
          createdAt: "2026-12-19T14:40:00.000Z",
        }),
      });
      expect(execRes.status).toBe(200);

      // Flag share is still 1.0, honest codeModeShare is 0.5 (1 of 2 graphs from a seat with real calls).
      const halfRes = await app.request("/api/graphs/summary?window_hours=1");
      expect(halfRes.status).toBe(200);
      const halfBody: unknown = await halfRes.json();
      expect(isRecord(halfBody)).toBe(true);
      if (!isRecord(halfBody)) return;
      expect(halfBody["codeModeSessionFlagShare"]).toBe(1);
      expect(halfBody["codeModeShare"]).toBe(0.5);
      expect(halfBody["codeExec"]).toEqual({ calls: 1, errors: 0, bridgeCalls: 3 });

      // Filtering by code_mode=standard excludes code_exec invocations.
      const stdRes = await app.request("/api/graphs/summary?window_hours=1&code_mode=standard");
      expect(stdRes.status).toBe(200);
      const stdBody: unknown = await stdRes.json();
      expect(isRecord(stdBody)).toBe(true);
      if (!isRecord(stdBody)) return;
      expect(stdBody["codeExec"]).toEqual({ calls: 0, errors: 0, bridgeCalls: 0 });
    } finally {
      db.close();
    }
  });

  it("reports graphShape (singleNodeGraphs, singleNodeGraphShare, avgNodesPerGraph) and nodeCount on GET /api/graphs", async () => {
    const db = createFullTestDb();
    try {
      const app = new Hono();
      app.route(
        "/api/graphs",
        graphRoutes(new SqliteEdgGraphStore(db), {
          clock: { now: () => parseInstant("2026-12-19T15:00:00.000Z") },
          codeExecStore: new SqliteCodeModeExecStore(db),
        }),
      );

      for (const [id, n] of [["g-one-a", 1], ["g-one-b", 1], ["g-four", 4]] as const) {
        const res = await app.request("/api/graphs/record", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(wireGraph({
            graphId: id,
            rigId: "openrig",
            ownerSession: "build-impl2@openrig",
            nodeCount: n,
            codeMode: true,
            createdAt: "2026-12-19T14:30:00.000Z",
          })),
        });
        expect(res.status).toBe(200);
      }

      const sumRes = await app.request("/api/graphs/summary?window_hours=1");
      expect(sumRes.status).toBe(200);
      const body: unknown = await sumRes.json();
      expect(isRecord(body)).toBe(true);
      if (!isRecord(body)) return;
      expect(body["graphShape"]).toEqual({
        measuredGraphs: 3,
        unmeasuredGraphs: 0,
        singleNodeGraphs: 2,
        singleNodeGraphShare: 2 / 3,
        avgNodesPerGraph: 2,
      });

      const listRes = await app.request("/api/graphs?window_hours=1");
      expect(listRes.status).toBe(200);
      const listBody: unknown = await listRes.json();
      expect(isRecord(listBody)).toBe(true);
      if (!isRecord(listBody)) return;
      const listed = Array.isArray(listBody["graphs"]) ? listBody["graphs"] : [];
      expect(listed.map((g) => (isRecord(g) ? [g["graphId"], g["nodeCount"]] : []))).toEqual([
        ["g-one-a", 1],
        ["g-one-b", 1],
        ["g-four", 4],
      ]);
    } finally {
      db.close();
    }
  });

  it("graphNodeCountOf handles nodes, steps, and malformed/unmeasured specJson honestly", () => {
    expect(graphNodeCountOf(JSON.stringify({ nodes: [{ id: "a" }, { id: "b" }] }))).toBe(2);
    expect(graphNodeCountOf(JSON.stringify({ steps: [{ id: "a" }] }))).toBe(1);
    expect(graphNodeCountOf("{bad json")).toBeNull();
    expect(graphNodeCountOf(JSON.stringify({ version: 1 }))).toBeNull();

    const store = new InMemoryEdgGraphStore();
    store.insertGraph({
      graphId: "g-unmeasured",
      graphHash: "h1",
      scope: { kind: "in_seat" },
      rigId: "r",
      ownerSession: "s@r",
      workflowInstanceId: null,
      rootQitemId: null,
      specJson: "{not-json",
      status: { kind: "completed" },
      codeMode: false,
      createdAt: timeTextOf("2026-12-19T14:00:00.000Z"),
      updatedAt: timeTextOf("2026-12-19T14:00:00.000Z"),
    });
    const report = summarizeEdgGraphs(store, { rig: null, seat: null, sinceIso: null, untilIso: null, windowHours: null });
    expect(report.graphShape).toEqual({
      measuredGraphs: 0,
      unmeasuredGraphs: 1,
      singleNodeGraphs: 0,
      singleNodeGraphShare: null,
      avgNodesPerGraph: null,
    });
  });

  it("emits a rig health vacuity notice when a running Code Mode seat burns tokens with 0 real openrig_code_exec calls, and clears once a real call lands", async () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const now = new Date();
      const t1 = new Date(now.getTime() - 20 * 60_000).toISOString();
      const t2 = new Date(now.getTime() - 5 * 60_000).toISOString();

      db.prepare(`INSERT INTO rigs (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)`).run("rig-1", "openrig", t1, t2);
      db.prepare(`INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd, code_mode, created_at) VALUES (?, ?, ?, 'codex', '/tmp', 1, ?)`).run("node-1", "rig-1", "build-impl2", t1);
      db.prepare(`INSERT INTO sessions (id, node_id, session_name, status, code_mode, created_at) VALUES (?, ?, 'build-impl2@openrig', 'running', 1, ?)`).run("sess-1", "node-1", t1);
      db.prepare(`INSERT INTO usage_samples (seat_session, node_id, lane, total_input_tokens, total_output_tokens, used_percentage, captured_at) VALUES (?, ?, 'context', ?, ?, ?, ?)`).run("build-impl2@openrig", "node-1", 10000, 2000, 10, t1);
      db.prepare(`INSERT INTO usage_samples (seat_session, node_id, lane, total_input_tokens, total_output_tokens, used_percentage, captured_at) VALUES (?, ?, 'context', ?, ?, ?, ?)`).run("build-impl2@openrig", "node-1", 60000, 12000, 30, t2);

      const { app } = createTestApp(db);
      const res1 = await app.request("/api/health");
      expect(res1.status).toBe(200);
      const body1: unknown = await res1.json();
      expect(isRecord(body1)).toBe(true);
      if (!isRecord(body1)) return;
      const coverage1: unknown[] = Array.isArray(body1["coverage"]) ? body1["coverage"] : [];
      const vacuity1: unknown = coverage1.find((c) => isRecord(c) && c["source"] === "code-mode-vacuity");
      expect(vacuity1).toBeDefined();
      if (!isRecord(vacuity1)) return;
      expect(vacuity1["status"]).toBe("notice");
      expect(String(vacuity1["reason"])).toContain("build-impl2@openrig");
      expect(String(vacuity1["reason"])).toContain("0 real Code Mode calls");

      // Record a real openrig_code_exec call inside the window -> vacuity notice clears!
      const execPost = await app.request("/api/graphs/code-exec", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          invocationId: "inv-clear-1",
          ownerSession: "build-impl2@openrig",
          runtime: "codex",
          ok: true,
          bridgeCalls: 2,
          durationMs: 40,
          createdAt: t2,
        }),
      });
      expect(execPost.status).toBe(200);

      const res2 = await app.request("/api/health");
      expect(res2.status).toBe(200);
      const body2: unknown = await res2.json();
      expect(isRecord(body2)).toBe(true);
      if (!isRecord(body2)) return;
      const coverage2: unknown[] = Array.isArray(body2["coverage"]) ? body2["coverage"] : [];
      const vacuity2: unknown = coverage2.find((c) => isRecord(c) && c["source"] === "code-mode-vacuity");
      expect(vacuity2).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("evaluateCodeModeVacuity ignores Claude Code, stopped, non-Code-Mode seats, and flags seats whose only call is stale outside the window", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const nowIso = "2026-12-19T16:00:00.000Z";
      const t1 = "2026-12-19T14:00:00.000Z";
      const t2 = "2026-12-19T15:30:00.000Z";
      const stale = "2026-12-19T08:00:00.000Z"; // > 6h before nowIso

      for (const [seat, node] of [
        ["claude-seat@openrig", "n-claude"],
        ["stopped-codex@openrig", "n-stopped"],
        ["standard-codex@openrig", "n-std"],
        ["stale-pi@openrig", "n-pi"],
      ] as const) {
        db.prepare(`INSERT INTO usage_samples (seat_session, node_id, lane, total_input_tokens, total_output_tokens, used_percentage, captured_at) VALUES (?, ?, 'context', 1000, 500, 5, ?)`).run(seat, node, t1);
        db.prepare(`INSERT INTO usage_samples (seat_session, node_id, lane, total_input_tokens, total_output_tokens, used_percentage, captured_at) VALUES (?, ?, 'context', 11000, 1500, 15, ?)`).run(seat, node, t2);
      }

      const codeExecStore = new InMemoryCodeModeExecStore();
      codeExecStore.recordInvocation({
        invocationId: "inv-stale",
        rigId: "openrig",
        ownerSession: "stale-pi@openrig",
        runtime: "pi",
        toolName: "openrig_code_exec",
        ok: true,
        errorCode: null,
        bridgeCalls: 3,
        durationMs: 50,
        createdAt: timeTextOf(stale),
      });

      const entries = evaluateCodeModeVacuity({
        seats: [
          { sessionName: "claude-seat@openrig", runtime: "claude-code", sessionStatus: "running", sessionCodeMode: true },
          { sessionName: "stopped-codex@openrig", runtime: "codex", sessionStatus: "stopped", sessionCodeMode: true },
          { sessionName: "standard-codex@openrig", runtime: "codex", sessionStatus: "running", sessionCodeMode: false },
          { sessionName: "stale-pi@openrig", runtime: "pi", sessionStatus: "running", sessionCodeMode: true },
        ],
        usageSamples: new SqliteUsageSamples(db),
        codeExecStore,
        nowIso,
        windowHours: 6,
      });

      expect(entries).toEqual([
        {
          sessionName: "stale-pi@openrig",
          runtime: "pi",
          tokensDelta: 11000,
          windowHours: 6,
        },
      ]);
    } finally {
      db.close();
    }
  });

  it("reportCodeModeExecInvocation posts factual telemetry with seat token and fails silent when daemon is unreachable", async () => {
    const ctx = codeModeTelemetryContextFromEnv({
      OPENRIG_DAEMON_URL: "http://127.0.0.1:4311/",
      OPENRIG_SESSION: "build-impl2@openrig",
      OPENRIG_RIG: "openrig",
      OPENRIG_RUNTIME: "codex",
      OPENRIG_SEAT_TOKEN: "tok-123",
    });
    expect(ctx.daemonUrl).toBe("http://127.0.0.1:4311");

    const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    const ok = await reportCodeModeExecInvocation(
      {
        invocationId: "inv-adapter-1",
        result: { ok: true, value: 1, logs: [], truncated: false, durationMs: 42, bridgeCalls: 3 },
      },
      {
        context: ctx,
        fetchImpl: (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const headersObj = isRecord(init?.headers)
            ? Object.fromEntries(Object.entries(init.headers).map(([k, v]) => [k, String(v)]))
            : {};
          const bodyObj: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : {};
          calls.push({ url, headers: headersObj, body: isRecord(bodyObj) ? bodyObj : {} });
          return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
        },
      },
    );
    expect(ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      url: "http://127.0.0.1:4311/api/graphs/code-exec",
      headers: { "content-type": "application/json", "x-openrig-seat-token": "tok-123" },
      body: {
        invocationId: "inv-adapter-1",
        rigId: "openrig",
        ownerSession: "build-impl2@openrig",
        runtime: "codex",
        toolName: "openrig_code_exec",
        ok: true,
        errorCode: null,
        bridgeCalls: 3,
        durationMs: 42,
      },
    });

    // Unreachable daemon -> returns false, never throws.
    const failed = await reportCodeModeExecInvocation(
      {
        result: { ok: false, code: "timeout", error: "boom", logs: [], durationMs: 10000 },
      },
      {
        context: ctx,
        fetchImpl: () => Promise.reject(new Error("ECONNREFUSED")),
      },
    );
    expect(failed).toBe(false);

    // Absent daemonUrl -> returns false without calling fetch.
    const skipped = await reportCodeModeExecInvocation(
      { result: { ok: true, value: null, logs: [], truncated: false, durationMs: 1 } },
      { context: codeModeTelemetryContextFromEnv({}) },
    );
    expect(skipped).toBe(false);
  });

  it("parseCodexRolloutExecCells distinguishes batched vs single native Codex exec cells, counts nested calls, dedupes call_id, and ignores non-exec tools", () => {
    const lines = [
      "{truncated first line",
      JSON.stringify({
        timestamp: "2026-12-20T12:00:00.000Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          call_id: "call-batched-multi",
          name: "exec",
          input: "const a = await tools.read_file({path:'a.ts'}); const b = await tools.grep({pattern:'x'}); return [a,b];",
        },
      }),
      // Duplicate call_id must be ignored.
      JSON.stringify({
        timestamp: "2026-12-20T12:00:01.000Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          call_id: "call-batched-multi",
          name: "exec",
          input: "tools.read_file({path:'dup.ts'})",
        },
      }),
      // Single textual tools.* call inside Promise.all -> batched=true, nestedCalls=1.
      JSON.stringify({
        timestamp: "2026-12-20T12:01:00.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "call-batched-promise",
          name: "exec",
          arguments: JSON.stringify({ code: "return await Promise.all(files.map((p) => tools.read_file({path: p})));" }),
        },
      }),
      // Single cell with 1 nested call.
      JSON.stringify({
        timestamp: "2026-12-20T12:02:00.000Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          call_id: "call-single-1",
          name: "exec",
          input: "return await tools.exec_command({cmd: 'git status'});",
        },
      }),
      // Non-exec tool (`exec_command` != `exec`) and outputs MUST NOT be counted.
      JSON.stringify({
        timestamp: "2026-12-20T12:02:05.000Z",
        type: "response_item",
        payload: { type: "function_call", call_id: "call-shell", name: "exec_command", arguments: "{}" },
      }),
      JSON.stringify({
        timestamp: "2026-12-20T12:02:06.000Z",
        type: "response_item",
        payload: { type: "custom_tool_call_output", call_id: "call-single-1", output: "ok" },
      }),
      JSON.stringify({
        timestamp: "2026-12-20T12:02:07.000Z",
        type: "event_msg",
        payload: { type: "task_complete" },
      }),
    ];

    const cells = parseCodexRolloutExecCells(lines, { rigId: "openrig", ownerSession: "verify-sec@openrig" });
    expect(cells).toEqual([
      {
        callId: "call-batched-multi",
        rigId: "openrig",
        ownerSession: "verify-sec@openrig",
        batched: true,
        nestedCalls: 2,
        createdAt: timeTextOf("2026-12-20T12:00:00.000Z"),
      },
      {
        callId: "call-batched-promise",
        rigId: "openrig",
        ownerSession: "verify-sec@openrig",
        batched: true,
        nestedCalls: 1,
        createdAt: timeTextOf("2026-12-20T12:01:00.000Z"),
      },
      {
        callId: "call-single-1",
        rigId: "openrig",
        ownerSession: "verify-sec@openrig",
        batched: false,
        nestedCalls: 1,
        createdAt: timeTextOf("2026-12-20T12:02:00.000Z"),
      },
    ]);
  });

  it("CodexRolloutExecCellsReader reads real rollout files, enforces bounded tail cap, and refuses symlinks", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vf4pb2-codex-rollout-"));
    try {
      const rolloutPath = path.join(tmpDir, "rollout.jsonl");
      const linkPath = path.join(tmpDir, "symlink.jsonl");
      const line1 = JSON.stringify({
        timestamp: "2026-12-20T11:00:00.000Z",
        type: "response_item",
        payload: { type: "custom_tool_call", call_id: "c1", name: "exec", input: "await tools.read_file({path:'a'}); await tools.grep({pattern:'b'});" },
      });
      const line2 = JSON.stringify({
        timestamp: "2026-12-20T12:00:00.000Z",
        type: "response_item",
        payload: { type: "custom_tool_call", call_id: "c2", name: "exec", input: "await tools.read_file({path:'c'});" },
      });
      fs.writeFileSync(rolloutPath, `${line1}\n${line2}\n`, "utf8");
      fs.symlinkSync(rolloutPath, linkPath);

      const fullReader = new CodexRolloutExecCellsReader({
        targets: () => [
          { rigId: "openrig", ownerSession: "verify-sec@openrig", rolloutPath },
          { rigId: "openrig", ownerSession: "symlink-seat@openrig", rolloutPath: linkPath },
          { rigId: "openrig", ownerSession: "dir-seat@openrig", rolloutPath: tmpDir },
          { rigId: "openrig", ownerSession: "missing-seat@openrig", rolloutPath: path.join(tmpDir, "nope.jsonl") },
        ],
      });
      const fullCells = fullReader.listNativeExecCells();
      expect(fullCells.map((c) => [c.ownerSession, c.callId, c.batched, c.nestedCalls])).toEqual([
        ["verify-sec@openrig", "c1", true, 2],
        ["verify-sec@openrig", "c2", false, 1],
      ]);

      // Bounded tail cap smaller than line1+line2 drops partial line1 cleanly and keeps line2.
      const tailReader = new CodexRolloutExecCellsReader({
        targets: () => [{ rigId: "openrig", ownerSession: "verify-sec@openrig", rolloutPath }],
        maxBytes: Buffer.byteLength(`${line2}\n`, "utf8") + 10,
      });
      const tailCells = tailReader.listNativeExecCells();
      expect(tailCells.map((c) => c.callId)).toEqual(["c2"]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("GET /api/graphs/summary counts native Codex exec cells (batched vs single) as verified Code Mode use and clears Codex vacuity", async () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const now = Date.now();
      const t1 = new Date(now - 90 * 60_000).toISOString();
      const t2 = new Date(now - 10 * 60_000).toISOString();
      const tOld = new Date(now - 10 * 3_600_000).toISOString();

      db.prepare(`INSERT INTO rigs (id, name, created_at, updated_at) VALUES ('openrig', 'openrig', ?, ?)`).run(t1, t2);
      db.prepare(`INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd, code_mode, created_at) VALUES ('n-codex', 'openrig', 'verify-sec', 'codex', '/tmp', 1, ?)`).run(t1);
      db.prepare(`INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd, code_mode, created_at) VALUES ('n-pi', 'openrig', 'build-pi', 'pi', '/tmp', 1, ?)`).run(t1);
      db.prepare(`INSERT INTO sessions (id, node_id, session_name, status, code_mode) VALUES ('s-codex', 'n-codex', 'verify-sec@openrig', 'running', 1)`).run();
      db.prepare(`INSERT INTO sessions (id, node_id, session_name, status, code_mode) VALUES ('s-pi', 'n-pi', 'build-pi@openrig', 'running', 1)`).run();

      // Both seats burn tokens inside the 6h window.
      for (const [seat, node] of [
        ["verify-sec@openrig", "n-codex"],
        ["build-pi@openrig", "n-pi"],
      ] as const) {
        db.prepare(`INSERT INTO usage_samples (seat_session, node_id, lane, total_input_tokens, total_output_tokens, used_percentage, captured_at) VALUES (?, ?, 'context', 2000, 1000, 5, ?)`).run(seat, node, t1);
        db.prepare(`INSERT INTO usage_samples (seat_session, node_id, lane, total_input_tokens, total_output_tokens, used_percentage, captured_at) VALUES (?, ?, 'context', 22000, 4000, 20, ?)`).run(seat, node, t2);
      }

      const nativeCells = [
        {
          callId: "c-batched",
          rigId: "openrig",
          ownerSession: "verify-sec@openrig",
          batched: true,
          nestedCalls: 3,
          createdAt: timeTextOf(t2),
        },
        {
          callId: "c-single",
          rigId: "openrig",
          ownerSession: "verify-sec@openrig",
          batched: false,
          nestedCalls: 1,
          createdAt: timeTextOf(t2),
        },
        {
          callId: "c-stale",
          rigId: "openrig",
          ownerSession: "verify-sec@openrig",
          batched: true,
          nestedCalls: 4,
          createdAt: timeTextOf(tOld),
        },
      ];

      const { app } = createTestApp(db, {
        appDeps: {
          codexNativeExecReader: { listNativeExecCells: () => nativeCells },
        },
      });

      // Record 1 code_mode graph for Codex seat (has native exec cells) and 1 for Pi seat (0 openrig_code_exec calls).
      for (const [graphId, ownerSession] of [
        ["g-codex", "verify-sec@openrig"],
        ["g-pi", "build-pi@openrig"],
      ] as const) {
        const res = await app.request("/api/graphs/record", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(wireGraph({ graphId, rigId: "openrig", ownerSession, nodeCount: 2, createdAt: t2, codeMode: true })),
        });
        expect(res.status).toBe(200);
      }

      // Summary over last 6h: stale native cell excluded; Codex counts as verified Code Mode (1/2 = 0.5), Pi does not.
      const sumRes = await app.request("/api/graphs/summary?window_hours=6");
      expect(sumRes.status).toBe(200);
      const sumBody: unknown = await sumRes.json();
      expect(isRecord(sumBody)).toBe(true);
      if (!isRecord(sumBody)) return;
      expect(sumBody["codeModeSessionFlagShare"]).toBe(1);
      expect(sumBody["codeModeShare"]).toBe(0.5);
      expect(sumBody["codeExec"]).toEqual({ calls: 0, errors: 0, bridgeCalls: 0 });
      expect(sumBody["codexNativeExec"]).toEqual({ cells: 2, batchedCells: 1, singleCells: 1, nestedCalls: 4 });

      // Health vacuity: verify-sec@openrig (Codex) cleared via native exec cells; build-pi@openrig (Pi) STILL flagged!
      const healthRes = await app.request("/api/health");
      expect(healthRes.status).toBe(200);
      const healthBody: unknown = await healthRes.json();
      expect(isRecord(healthBody)).toBe(true);
      if (!isRecord(healthBody)) return;
      const coverage: unknown[] = Array.isArray(healthBody["coverage"]) ? healthBody["coverage"] : [];
      const vacuity: unknown = coverage.find((c) => isRecord(c) && c["source"] === "code-mode-vacuity");
      expect(vacuity).toBeDefined();
      if (!isRecord(vacuity)) return;
      expect(String(vacuity["reason"])).toContain("build-pi@openrig");
      expect(String(vacuity["reason"])).not.toContain("verify-sec@openrig");
    } finally {
      db.close();
    }
  });

  it("NodeCodeModeExecutor surfaces bridgeCalls and handleCodeModeMcpMessage reports telemetry fire-and-forget without blocking or throwing", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vf4pb2-mcp-exec-"));
    try {
      fs.writeFileSync(path.join(tmpDir, "hello.txt"), "world", "utf8");
      const executor = new NodeCodeModeExecutor();
      const recorded: ReportCodeModeExecInput[] = [];

      const okRes = await handleCodeModeMcpMessage(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "openrig_code_exec",
            arguments: {
              code: 'const files = await ws.listFiles("."); const text = await ws.readText("hello.txt"); return { files, text };',
            },
          },
        },
        tmpDir,
        executor,
        {
          runtime: "agy",
          reportTelemetry: (input) => {
            recorded.push(input);
            return Promise.reject(new Error("simulated telemetry failure"));
          },
        },
      );

      expect(okRes).not.toBeNull();
      expect(recorded).toHaveLength(1);
      expect(recorded[0]?.runtime).toBe("agy");
      expect(recorded[0]?.result.ok).toBe(true);
      expect(recorded[0]?.result.bridgeCalls).toBe(2);

      // Synchronous throw in telemetry sink must never fail the MCP tool response.
      const blockedRes = await handleCodeModeMcpMessage(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "openrig_code_exec",
            arguments: { code: "process.exit(1)" },
          },
        },
        tmpDir,
        executor,
        {
          runtime: "agy",
          reportTelemetry: (input) => {
            recorded.push(input);
            throw new Error("sync telemetry failure");
          },
        },
      );
      expect(blockedRes).not.toBeNull();
      expect(recorded).toHaveLength(2);
      expect(recorded[1]?.result.ok).toBe(false);
      expect(recorded[1]?.result.bridgeCalls).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
