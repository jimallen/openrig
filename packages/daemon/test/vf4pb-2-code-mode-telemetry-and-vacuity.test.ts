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
  CodeModeExecInputError,
  InMemoryCodeModeExecStore,
  parseCodeModeExecInvocationInput,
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
import { TypeScriptCodexExecScriptAnalyzer } from "../src/adapters/typescript-codex-exec-script-analyzer.js";
import { NodeCodeModeExecutor } from "../src/adapters/code-mode-executor.js";
import { handleCodeModeMcpMessage } from "../src/adapters/code-mode-mcp-server.js";
import { parseInstant, timeTextOf } from "../src/domain/time-values.js";
import { SqliteEdgGraphStore } from "../src/adapters/sqlite-edg-graph-store.js";
import { SqliteCodeModeExecStore } from "../src/adapters/sqlite-code-mode-exec-store.js";
import { SqliteSeatCredentialStore } from "../src/adapters/sqlite-seat-credentials.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SeatCredentials } from "../src/domain/seat-identity/seat-credentials.js";
import { SEAT_CREDENTIAL_ENV, SEAT_CREDENTIAL_HEADER } from "../src/domain/seat-identity/seat-credential.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { graphRoutes } from "../src/routes/graphs.js";
import { Hono } from "hono";
import type Database from "better-sqlite3";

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

function mintSeatCredentialForTest(
  db: Database.Database,
  opts: {
    readonly rigId: string;
    readonly rigName: string;
    readonly nodeId: string;
    readonly logicalId: string;
    readonly runtime: string;
    readonly sessionName: string;
    readonly nowIso?: string;
    readonly codeMode?: number;
    readonly markRunning?: boolean;
  },
): { readonly seatCredentials: SeatCredentials; readonly credential: string } {
  const now = opts.nowIso ?? "2026-12-19T14:00:00.000Z";
  db.prepare(`INSERT OR IGNORE INTO rigs (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)`).run(opts.rigId, opts.rigName, now, now);
  db.prepare(`INSERT OR IGNORE INTO nodes (id, rig_id, logical_id, runtime, cwd, code_mode, created_at) VALUES (?, ?, ?, ?, '/tmp', ?, ?)`).run(
    opts.nodeId,
    opts.rigId,
    opts.logicalId,
    opts.runtime,
    opts.codeMode ?? 1,
    now,
  );
  const records = new SqliteSessionRecords(db);
  let seq = 0;
  const seatCredentials = new SeatCredentials({
    store: new SqliteSeatCredentialStore(db),
    source: { next: () => String(++seq).padStart(43, "a") },
    records,
  });
  const generation = `gen-${opts.nodeId}-1`;
  const minted = seatCredentials.mint(mintNodeId(opts.nodeId), generation, "launch");
  if (!minted) throw new Error("failed to mint test seat credential");
  const session = records.registerSession(mintNodeId(opts.nodeId), mintSessionName(opts.sessionName), { reservedGeneration: generation });
  if (opts.markRunning) {
    records.transition(session.id, "running");
  }
  return { seatCredentials, credential: minted.credential.reveal() };
}

describe("workspaces-vf4pb.2 — truthful code_mode_share, real openrig_code_exec counts, graph shape, and vacuity notice", () => {
  it("POST /api/graphs/code-exec records real invocations (calls, errors, bridge_calls) separately and idempotently", async () => {
    const db = createFullTestDb();
    try {
      const { seatCredentials, credential } = mintSeatCredentialForTest(db, {
        rigId: "rig-1",
        rigName: "openrig",
        nodeId: "node-impl2",
        logicalId: "build-impl2",
        runtime: "codex",
        sessionName: "build-impl2@openrig",
      });
      const { app } = createTestApp(db, { appDeps: { seatCredentials } });
      const r1 = await app.request("/api/graphs/code-exec", {
        method: "POST",
        headers: { "content-type": "application/json", [SEAT_CREDENTIAL_HEADER]: credential },
        body: JSON.stringify({
          invocationId: "inv-1",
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
        headers: { "content-type": "application/json", [SEAT_CREDENTIAL_HEADER]: credential },
        body: JSON.stringify({
          invocationId: "inv-1",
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
        headers: { "content-type": "application/json", [SEAT_CREDENTIAL_HEADER]: credential },
        body: JSON.stringify({
          invocationId: "inv-2",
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
      const { seatCredentials, credential } = mintSeatCredentialForTest(db, {
        rigId: "rig-r",
        rigName: "r",
        nodeId: "node-a",
        logicalId: "a",
        runtime: "codex",
        sessionName: "a@r",
      });
      const { app } = createTestApp(db, { appDeps: { seatCredentials } });
      for (const payload of [
        { ownerSession: "a@r" }, // missing boolean ok
        { ok: true, bridgeCalls: -1 },
        { ok: true, bridgeCalls: 1.5 },
        { ok: true, bridgeCalls: 65 },
        { ok: true, toolName: "bash" },
        { ok: false, errorCode: "arbitrary_string" },
        { ok: true, createdAt: "not-a-timestamp" },
      ]) {
        const res = await app.request("/api/graphs/code-exec", {
          method: "POST",
          headers: { "content-type": "application/json", [SEAT_CREDENTIAL_HEADER]: credential },
          body: JSON.stringify(payload),
        });
        expect(res.status).toBe(400);
      }
      const huge = await app.request("/api/graphs/code-exec", {
        method: "POST",
        headers: { "content-type": "application/json", [SEAT_CREDENTIAL_HEADER]: credential },
        body: JSON.stringify({ ok: true, invocationId: "x".repeat(70_000) }),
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
          resolveSeatRuntime: () => "pi",
          // review-282b F2: both owners are openrig_code_exec (pi) seats, whose calls are all in the store.
          resolveSessionRuntime: () => "pi",
          resolveSeatCredential: (c) =>
            c.req.header(SEAT_CREDENTIAL_HEADER) === "test-cred-impl2"
              ? { kind: "seat", seat: mintNodeId("node-impl2"), generation: "gen-node-impl2-1", sessionName: mintSessionName("build-impl2@openrig") }
              : { kind: "absent" },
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
        headers: { "content-type": "application/json", [SEAT_CREDENTIAL_HEADER]: "test-cred-impl2" },
        body: JSON.stringify({
          invocationId: "inv-real-1",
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

      const { seatCredentials, credential } = mintSeatCredentialForTest(db, {
        rigId: "rig-1",
        rigName: "openrig",
        nodeId: "node-1",
        logicalId: "build-impl2",
        runtime: "pi",
        sessionName: "build-impl2@openrig",
        nowIso: t1,
        codeMode: 1,
        markRunning: true,
      });
      db.prepare(`INSERT INTO usage_samples (seat_session, node_id, lane, total_input_tokens, total_output_tokens, used_percentage, captured_at) VALUES (?, ?, 'context', ?, ?, ?, ?)`).run("build-impl2@openrig", "node-1", 10000, 2000, 10, t1);
      db.prepare(`INSERT INTO usage_samples (seat_session, node_id, lane, total_input_tokens, total_output_tokens, used_percentage, captured_at) VALUES (?, ?, 'context', ?, ?, ?, ?)`).run("build-impl2@openrig", "node-1", 60000, 12000, 30, t2);

      const { app } = createTestApp(db, { appDeps: { seatCredentials } });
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
        headers: { "content-type": "application/json", [SEAT_CREDENTIAL_HEADER]: credential },
        body: JSON.stringify({
          invocationId: "inv-clear-1",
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
          evidence: "zero_calls",
          rolloutCoverage: null,
        },
      ]);
    } finally {
      db.close();
    }
  });

  it("reportCodeModeExecInvocation posts factual telemetry with seat credential header and fails silent when daemon is unreachable", async () => {
    const ctx = codeModeTelemetryContextFromEnv({
      OPENRIG_DAEMON_URL: "http://127.0.0.1:4311/",
      OPENRIG_SESSION: "build-impl2@openrig",
      OPENRIG_RIG: "openrig",
      OPENRIG_RUNTIME: "codex",
      [SEAT_CREDENTIAL_ENV]: "orseat1_testcred123",
    });
    expect(ctx.daemonUrl).toBe("http://127.0.0.1:4311");
    expect(ctx.seatCredential).toBe("orseat1_testcred123");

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
      headers: { "content-type": "application/json", [SEAT_CREDENTIAL_HEADER]: "orseat1_testcred123" },
      body: {
        invocationId: "inv-adapter-1",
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

    // Absent daemonUrl or seatCredential -> returns false without calling fetch.
    const skipped = await reportCodeModeExecInvocation(
      { result: { ok: true, value: null, logs: [], truncated: false, durationMs: 1 } },
      { context: codeModeTelemetryContextFromEnv({}) },
    );
    expect(skipped).toBe(false);

    const noCred = await reportCodeModeExecInvocation(
      { result: { ok: true, value: null, logs: [], truncated: false, durationMs: 1 } },
      { context: codeModeTelemetryContextFromEnv({ OPENRIG_DAEMON_URL: "http://127.0.0.1:4311" }) },
    );
    expect(noCred).toBe(false);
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

    const cells = parseCodexRolloutExecCells(lines, { rigId: "openrig", ownerSession: "verify-sec@openrig" }, new TypeScriptCodexExecScriptAnalyzer());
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
          { rigId: "openrig", ownerSession: "verify-sec@openrig", rolloutPath, allowedRoots: [tmpDir] },
          { rigId: "openrig", ownerSession: "symlink-seat@openrig", rolloutPath: linkPath, allowedRoots: [tmpDir] },
          { rigId: "openrig", ownerSession: "dir-seat@openrig", rolloutPath: tmpDir, allowedRoots: [tmpDir] },
          { rigId: "openrig", ownerSession: "missing-seat@openrig", rolloutPath: path.join(tmpDir, "nope.jsonl"), allowedRoots: [tmpDir] },
        ],
      });
      const fullCells = fullReader.readNativeExec().cells;
      expect(fullCells.map((c) => [c.ownerSession, c.callId, c.batched, c.nestedCalls])).toEqual([
        ["verify-sec@openrig", "c1", true, 2],
        ["verify-sec@openrig", "c2", false, 1],
      ]);

      // Bounded tail cap smaller than line1+line2 drops partial line1 cleanly and keeps line2.
      const tailReader = new CodexRolloutExecCellsReader({
        targets: () => [{ rigId: "openrig", ownerSession: "verify-sec@openrig", rolloutPath, allowedRoots: [tmpDir] }],
        maxBytes: Buffer.byteLength(`${line2}\n`, "utf8") + 10,
      });
      const tailCells = tailReader.readNativeExec().cells;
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
          codexNativeExecReader: { readNativeExec: () => ({ cells: nativeCells, coverage: [], enumeration: "complete" }) },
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
      expect(sumBody["codexNativeExec"]).toEqual({ cells: 2, batchedCells: 1, singleCells: 1, nestedUnknownCells: 0, nestedCalls: 4 });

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

  it("review-262 F1: POST /api/graphs/code-exec requires a verified seat credential, derives seat/rig/runtime from it, bounds bridgeCalls, and enforces closed errorCode enum", async () => {
    const db = createFullTestDb();
    try {
      const now = "2026-12-20T14:00:00.000Z";
      db.prepare("INSERT INTO rigs (id, name, created_at, updated_at) VALUES ('r-1', 'openrig', ?, ?)").run(now, now);
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd, code_mode, created_at) VALUES ('n-pi', 'r-1', 'build-pi', 'pi', '/tmp', 1, ?)").run(now);
      let seq = 0;
      const baseSetup = createTestApp(db);
      const seatCredentials = new SeatCredentials({
        store: new SqliteSeatCredentialStore(db),
        source: { next: () => String(++seq).padStart(43, "a") },
        records: baseSetup.sessionRecords,
      });
      const minted = seatCredentials.mint(mintNodeId("n-pi"), "gen-pi-1", "launch");
      expect(minted).not.toBeNull();
      if (!minted) return;
      baseSetup.sessionRecords.registerSession(mintNodeId("n-pi"), mintSessionName("build-pi@openrig"), { reservedGeneration: "gen-pi-1" });
      const { app } = createTestApp(db, { appDeps: { seatCredentials } });

      // 1. Unauthenticated peer POST (no seat credential) MUST be refused (401/403) with 0 persisted rows.
      const unauth = await app.request("/api/graphs/code-exec", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          invocationId: "forged-unauth",
          ownerSession: "other-seat@other-rig",
          rigId: "other-rig",
          runtime: "codex",
          ok: true,
          bridgeCalls: 1,
          durationMs: 10,
          createdAt: now,
        }),
      });
      expect([401, 403]).toContain(unauth.status);

      // 2. Forged/unknown seat credential MUST be refused (403).
      const forged = await app.request("/api/graphs/code-exec", {
        method: "POST",
        headers: { "content-type": "application/json", [SEAT_CREDENTIAL_HEADER]: "orseat1_" + "b".repeat(43) },
        body: JSON.stringify({ invocationId: "forged-cred", ok: true, bridgeCalls: 1, durationMs: 10, createdAt: now }),
      });
      expect(forged.status).toBe(403);

      // 3. Authenticated seat POST with bridgeCalls > CODE_MODE_LIMITS.maxBridgeCalls (64) MUST be refused (400).
      const hugeBridge = await app.request("/api/graphs/code-exec", {
        method: "POST",
        headers: { "content-type": "application/json", [SEAT_CREDENTIAL_HEADER]: minted.credential.reveal() },
        body: JSON.stringify({ invocationId: "huge-bridge", ok: true, bridgeCalls: 12345, durationMs: 10, createdAt: now }),
      });
      expect(hugeBridge.status).toBe(400);

      // 4. Authenticated seat POST with arbitrary free-text errorCode MUST be refused (400).
      const freeTextErr = await app.request("/api/graphs/code-exec", {
        method: "POST",
        headers: { "content-type": "application/json", [SEAT_CREDENTIAL_HEADER]: minted.credential.reveal() },
        body: JSON.stringify({ invocationId: "secret-err", ok: false, errorCode: "Bearer fixture-secret", bridgeCalls: 1, durationMs: 10, createdAt: now }),
      });
      expect(freeTextErr.status).toBe(400);

      // 5. Authenticated seat POST with spoofed body ownerSession/rigId/runtime MUST derive seat, rig, and runtime from credential (ignoring body identity).
      const spoofed = await app.request("/api/graphs/code-exec", {
        method: "POST",
        headers: { "content-type": "application/json", [SEAT_CREDENTIAL_HEADER]: minted.credential.reveal() },
        body: JSON.stringify({
          invocationId: "auth-valid-1",
          ownerSession: "victim@other-rig",
          rigId: "other-rig",
          runtime: "codex",
          ok: true,
          bridgeCalls: 3,
          durationMs: 42,
          createdAt: now,
        }),
      });
      expect(spoofed.status).toBe(200);
      const store = new SqliteCodeModeExecStore(db);
      const rows = store.listInvocations();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        invocationId: "auth-valid-1",
        ownerSession: "build-pi@openrig",
        rigId: "openrig",
        runtime: "pi",
        bridgeCalls: 3,
      });
    } finally {
      db.close();
    }
  });

  it("review-262 F2: CodexRolloutExecCellsReader refuses ancestor symlinks, paths outside allowedRoots, and non-.jsonl files", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vf4pb2-f2-contain-"));
    try {
      const expected = path.join(tmpDir, "expected");
      const outside = path.join(tmpDir, "outside");
      fs.mkdirSync(path.join(expected, "real-sessions"), { recursive: true });
      fs.mkdirSync(outside, { recursive: true });
      const cellLine = (callId: string) => JSON.stringify({
        timestamp: "2026-12-20T12:00:00.000Z",
        type: "response_item",
        payload: { type: "custom_tool_call", call_id: callId, name: "exec", input: "await tools.read_file({path:'a'});" },
      });
      const outsideFile = path.join(outside, "rollout.jsonl");
      const realFile = path.join(expected, "real-sessions", "rollout.jsonl");
      const nonJsonl = path.join(expected, "auth.json");
      fs.writeFileSync(outsideFile, `${cellLine("outside-call")}\n`, "utf8");
      fs.writeFileSync(realFile, `${cellLine("inside-call")}\n`, "utf8");
      fs.writeFileSync(nonJsonl, `${cellLine("non-jsonl-call")}\n`, "utf8");
      // Ancestor symlink: expected/sessions -> outside
      fs.symlinkSync(outside, path.join(expected, "sessions"));

      const reader = new CodexRolloutExecCellsReader({
        targets: () => [
          { rigId: "openrig", ownerSession: "ancestor-sym@openrig", rolloutPath: path.join(expected, "sessions", "rollout.jsonl"), allowedRoots: [expected] },
          { rigId: "openrig", ownerSession: "outside-direct@openrig", rolloutPath: outsideFile, allowedRoots: [expected] },
          { rigId: "openrig", ownerSession: "non-jsonl@openrig", rolloutPath: nonJsonl, allowedRoots: [expected] },
          { rigId: "openrig", ownerSession: "real-seat@openrig", rolloutPath: realFile, allowedRoots: [expected] },
        ],
      });
      const cells = reader.readNativeExec().cells;
      expect(cells.map((c) => [c.ownerSession, c.callId])).toEqual([["real-seat@openrig", "inside-call"]]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("review-262 F3: domain/code-mode-exec/invocations.ts has zero node:* imports (HEX-001)", () => {
    const src = fs.readFileSync(new URL("../src/domain/code-mode-exec/invocations.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/from\s+["']node:/);
  });
});

describe("workspaces-vf4pb.2 — review-262b battery pins (edges the first battery left unpinned)", () => {
  function insertFixtureGraph(store: InMemoryEdgGraphStore, graphId: string, specJson: string): void {
    store.insertGraph({
      graphId,
      graphHash: `h-${graphId}`,
      scope: { kind: "in_seat" },
      rigId: "openrig",
      ownerSession: "build-impl2@openrig",
      workflowInstanceId: null,
      rootQitemId: null,
      specJson,
      status: { kind: "completed" },
      codeMode: true,
      createdAt: timeTextOf("2026-12-19T14:00:00.000Z"),
      updatedAt: timeTextOf("2026-12-19T14:00:00.000Z"),
    });
  }

  it("a 2-node graph is not a single-node wrapper, and an unmeasured graph does not dilute avg nodes per graph", () => {
    const store = new InMemoryEdgGraphStore();
    insertFixtureGraph(store, "g-one", buildSpec("g-one", 1).specJson);
    insertFixtureGraph(store, "g-two", buildSpec("g-two", 2).specJson);
    insertFixtureGraph(store, "g-unmeasured", "{not-json");
    const report = summarizeEdgGraphs(store, { rig: null, seat: null, sinceIso: null, untilIso: null, windowHours: null });
    expect(report.graphShape).toEqual({
      measuredGraphs: 2,
      unmeasuredGraphs: 1,
      singleNodeGraphs: 1,
      singleNodeGraphShare: 0.5,
      avgNodesPerGraph: 1.5,
    });
  });

  it("openrig_code_exec calls count only inside [since, until): one at until or outside the window is not counted", () => {
    const store = new InMemoryEdgGraphStore();
    const invocation = (createdAt: string) => ({ rigId: "openrig", ownerSession: "build-impl2@openrig", ok: true, bridgeCalls: 1, createdAt });
    const report = summarizeEdgGraphs(
      store,
      { rig: null, seat: null, sinceIso: "2026-11-03T14:00:00.000Z", untilIso: "2026-11-03T15:00:00.000Z", windowHours: null },
      [
        invocation("2026-11-03T13:59:59.999Z"),
        invocation("2026-11-03T14:00:00.000Z"),
        invocation("2026-11-03T14:59:59.999Z"),
        invocation("2026-11-03T15:00:00.000Z"),
        invocation("2026-11-03T18:00:00.000Z"),
      ],
    );
    expect(report.codeExec).toEqual({ calls: 2, errors: 0, bridgeCalls: 2 });
  });

  it("a successful openrig_code_exec record carrying an errorCode is refused, so a success never stores an error", () => {
    const parse = (raw: unknown) => parseCodeModeExecInvocationInput(raw, {
      nowIso: "2026-11-03T14:00:00.000Z",
      authenticated: { ownerSession: "build-impl2@openrig", rigId: "openrig", runtime: "agy" },
      mintId: () => "minted-id",
    });
    expect(() => parse({ ok: true, errorCode: "timeout" })).toThrow(CodeModeExecInputError);
    expect(() => parse({ ok: true, errorCode: "timeout" })).toThrow("errorCode must be null when ok is true");
    expect(parse({ ok: false, errorCode: "timeout" }).errorCode).toBe("timeout");
    expect(parse({ ok: true, errorCode: null }).errorCode).toBeNull();
  });

  it("the reporter sends a failed call's error code, and with no seat credential it posts nothing at all", async () => {
    const bodies: unknown[] = [];
    const recordingFetch: typeof fetch = (_input, init) => {
      bodies.push(typeof init?.body === "string" ? JSON.parse(init.body) : null);
      return Promise.resolve(new Response("{}", { status: 200 }));
    };
    const withCred = codeModeTelemetryContextFromEnv({ OPENRIG_DAEMON_URL: "http://127.0.0.1:9", [SEAT_CREDENTIAL_ENV]: "orseat1_fixture" });
    const sent = await reportCodeModeExecInvocation(
      { invocationId: "inv-failed", result: { ok: false, code: "timeout", error: "boom", logs: [], durationMs: 7, bridgeCalls: 1 } },
      { context: withCred, fetchImpl: recordingFetch },
    );
    expect(sent).toBe(true);
    expect(bodies).toEqual([{ invocationId: "inv-failed", toolName: "openrig_code_exec", ok: false, errorCode: "timeout", bridgeCalls: 1, durationMs: 7 }]);

    const noCred = codeModeTelemetryContextFromEnv({ OPENRIG_DAEMON_URL: "http://127.0.0.1:9" });
    const skipped = await reportCodeModeExecInvocation(
      { result: { ok: true, value: null, logs: [], truncated: false, durationMs: 1 } },
      { context: noCred, fetchImpl: recordingFetch },
    );
    expect(skipped).toBe(false);
    expect(bodies).toHaveLength(1);
  });

  it("a telemetry report that never settles does not hold back the openrig_code_exec tool response", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vf4pb2-mcp-hang-"));
    try {
      let reported = 0;
      const response = handleCodeModeMcpMessage(
        { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "openrig_code_exec", arguments: { code: "return 1;" } } },
        tmpDir,
        new NodeCodeModeExecutor(),
        {
          runtime: "agy",
          reportTelemetry: () => {
            reported += 1;
            return new Promise<never>(() => undefined);
          },
        },
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      const held: Promise<"held"> = new Promise((resolve) => { timer = setTimeout(() => { resolve("held"); }, 5_000); });
      try {
        const outcome = await Promise.race([response, held]);
        expect(outcome).not.toBe("held");
        expect(outcome).not.toBeNull();
      } finally {
        if (timer) clearTimeout(timer);
      }
      expect(reported).toBe(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("a rollout inside the second allowed root (the shared Codex home) is read, not refused by the first root", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vf4pb2-two-roots-"));
    try {
      const seatHome = path.join(tmpDir, "seat-home");
      const codexHome = path.join(tmpDir, "codex-home");
      fs.mkdirSync(seatHome, { recursive: true });
      fs.mkdirSync(path.join(codexHome, "sessions"), { recursive: true });
      const rollout = path.join(codexHome, "sessions", "rollout.jsonl");
      fs.writeFileSync(rollout, `${JSON.stringify({
        timestamp: "2026-11-03T12:00:00.000Z",
        type: "response_item",
        payload: { type: "custom_tool_call", call_id: "shared-home-call", name: "exec", input: "await tools.read_file({path:'a'});" },
      })}\n`, "utf8");
      const reader = new CodexRolloutExecCellsReader({
        targets: () => [{ rigId: "openrig", ownerSession: "build-impl2@openrig", rolloutPath: rollout, allowedRoots: [seatHome, codexHome] }],
      });
      expect(reader.readNativeExec().cells.map((c) => c.callId)).toEqual(["shared-home-call"]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
  it("a usage database without usage_samples reads as empty, while a closed one throws so telemetry answers 503, not empty", () => {
    const bare = createDb();
    try {
      const samples = new SqliteUsageSamples(bare);
      expect(samples.series({})).toEqual([]);
      expect(samples.completeSeries({})).toEqual([]);
      expect(samples.seatsWithSamples()).toEqual([]);
    } finally {
      bare.close();
    }
    const closed = createDb();
    migrate(closed, ALL_MIGRATIONS);
    const closedSamples = new SqliteUsageSamples(closed);
    closed.close();
    expect(() => closedSamples.series({})).toThrow();
    expect(() => closedSamples.seatsWithSamples()).toThrow();
  });
});
