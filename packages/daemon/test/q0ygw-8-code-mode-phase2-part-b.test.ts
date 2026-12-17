/**
 * workspaces-q0ygw.8 (Part B): RED-first tests for tagging `sessions.code_mode` onto `edg_graphs`,
 * `/api/graphs/record`, `GET /api/graphs/summary` (`byCodeMode` + `?code_mode=` filter),
 * migration 156, and queue-continuation `sessions.code_mode` capture.
 */
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { edgGraphsAndCertificatesSchema } from "../src/db/migrations/154_edg_graphs_and_certificates.js";
import { edgGraphsCodeModeSchema } from "../src/db/migrations/156_edg_graphs_code_mode.js";
import { SqliteEdgGraphStore, resolveSessionCodeModeForEdg } from "../src/adapters/sqlite-edg-graph-store.js";
import { InMemoryEdgGraphStore } from "../src/domain/edg/in-memory-edg-graph-store.js";
import {
  parseEdgSummaryQueryEntries,
  summarizeEdgGraphs,
  validateGraph,
  type StoredEdgGraph,
} from "../src/domain/edg/ports.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { must } from "./helpers/must.js";

function validSpec(graphId: string): { specJson: string; graphHash: string } {
  const raw = {
    version: 1,
    graph_id: graphId,
    nodes: [{ id: "step1", kind: "exec", argv: ["echo", "ok"], timeout_ms: 5000, guard: { op: "always" } }],
  };
  const checked = validateGraph(raw);
  if (!checked.ok) throw new Error(`invalid test spec: ${JSON.stringify(checked.refusals)}`);
  return { specJson: JSON.stringify(raw), graphHash: checked.spec.graphHash };
}

function wireSnapshot(graphId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const { specJson, graphHash } = validSpec(graphId);
  const t = "2026-12-15T16:00:00.000Z";
  return {
    graph: {
      graphId,
      graphHash,
      scope: "in_seat",
      rigId: "alpha",
      ownerSession: null,
      workflowInstanceId: null,
      rootQitemId: null,
      specJson,
      status: "completed",
      createdAt: t,
      updatedAt: t,
      ...overrides,
    },
    executions: [
      {
        executionId: `${graphId}:step1:1`,
        graphId,
        nodeId: "step1",
        attempt: 1,
        status: "ok",
        exitCode: 0,
        stdoutTail: "ok\n",
        stderrTail: "",
        spillPath: null,
        receiptHash: "a".repeat(64),
        startedAt: t,
        finishedAt: t,
      },
    ],
    certificates: [
      {
        certId: createHash("sha256").update(`cert:${graphId}`).digest("hex"),
        graphId,
        graphHash,
        nodeId: "step1",
        predReceiptHashesJson: "[]",
        exactArgsHash: "c".repeat(64),
        receiptHash: "a".repeat(64),
        bypassedBoundary: "in_seat_turn",
        selectorKind: "deterministic",
        selectorTokens: 0,
        createdAt: t,
      },
    ],
  };
}

describe("workspaces-q0ygw.8 Part B: sessions.code_mode in edg_graphs, /api/graphs/record, and /api/graphs/summary", () => {
  it("migration 156 adds nullable code_mode INTEGER to edg_graphs while preserving existing pre-156 rows as null (unrecorded)", () => {
    const db = new Database(":memory:");
    try {
      migrate(db, [edgGraphsAndCertificatesSchema]);
      const { specJson, graphHash } = validSpec("pre-156-graph");
      db.prepare(
        `INSERT INTO edg_graphs (graph_id, graph_hash, scope, rig_id, owner_session, workflow_instance_id, root_qitem_id, spec_json, status, created_at, updated_at)
         VALUES (?, ?, 'in_seat', 'alpha', 'impl@alpha', NULL, NULL, ?, 'completed', '2026-12-15T10:00:00.000Z', '2026-12-15T10:00:00.000Z')`,
      ).run("pre-156-graph", graphHash, specJson);

      migrate(db, [edgGraphsAndCertificatesSchema, edgGraphsCodeModeSchema]);
      const store = new SqliteEdgGraphStore(db);
      const loaded = store.getGraph("pre-156-graph");
      expect(loaded).not.toBeNull();
      expect(must(loaded).codeMode).toBeNull();

      // Verify ALL_MIGRATIONS includes 156.
      expect(ALL_MIGRATIONS.some((m) => m.name === "156_edg_graphs_code_mode.sql")).toBe(true);
    } finally {
      db.close();
    }
  });

  it("SqliteEdgGraphStore round-trips all 3 honest states: true (1), false (0), and null (NULL)", () => {
    const db = createFullTestDb();
    try {
      const store = new SqliteEdgGraphStore(db);
      for (const [id, codeMode] of [
        ["cm-true", true],
        ["cm-false", false],
        ["cm-null", null],
      ] as const) {
        const { specJson, graphHash } = validSpec(id);
        const g: StoredEdgGraph = {
          graphId: id,
          graphHash,
          scope: { kind: "in_seat" },
          rigId: "alpha",
          ownerSession: `seat-${id}@alpha`,
          workflowInstanceId: null,
          rootQitemId: null,
          specJson,
          status: { kind: "completed" },
          codeMode,
          createdAt: timeTextOf("2026-12-15T16:00:00.000Z"),
          updatedAt: timeTextOf("2026-12-15T16:00:00.000Z"),
        };
        store.insertGraph(g);
        expect(store.getGraph(id)?.codeMode).toBe(codeMode);
      }
    } finally {
      db.close();
    }
  });

  it("POST /api/graphs/record resolves sessions.code_mode authoritatively (1 -> true, NULL -> false, absent session -> null) and replays cleanly", async () => {
    const db = createFullTestDb();
    try {
      // Seed one rig + two seats: one session launched in Code Mode (code_mode=1), one standard (code_mode=NULL).
      db.prepare(`INSERT INTO rigs (id, name, created_at) VALUES ('rig-a', 'alpha', '2026-12-15T00:00:00Z')`).run();
      db.prepare(`INSERT INTO nodes (id, rig_id, logical_id, role, runtime, created_at) VALUES ('node-cm', 'rig-a', 'cm', 'impl', 'claude-code', '2026-12-15T00:00:00Z')`).run();
      db.prepare(`INSERT INTO nodes (id, rig_id, logical_id, role, runtime, created_at) VALUES ('node-std', 'rig-a', 'std', 'impl', 'claude-code', '2026-12-15T00:00:00Z')`).run();
      db.prepare(`INSERT INTO sessions (id, node_id, session_name, status, code_mode, created_at) VALUES ('sess-cm', 'node-cm', 'cm@alpha', 'running', 1, '2026-12-15T00:00:00Z')`).run();
      db.prepare(`INSERT INTO sessions (id, node_id, session_name, status, code_mode, created_at) VALUES ('sess-std', 'node-std', 'std@alpha', 'running', NULL, '2026-12-15T00:00:00Z')`).run();

      expect(resolveSessionCodeModeForEdg(db, "cm@alpha")).toBe(true);
      expect(resolveSessionCodeModeForEdg(db, "std@alpha")).toBe(false);
      expect(resolveSessionCodeModeForEdg(db, "ghost@alpha")).toBeNull();

      const { app } = createTestApp(db);

      // 1. Omitted codeMode for cm@alpha -> tagged true from sessions.code_mode = 1.
      const r1 = await app.request("/api/graphs/record", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(wireSnapshot("g-cm", { ownerSession: "cm@alpha" })),
      });
      expect(r1.status).toBe(200);

      // 2. Omitted codeMode for std@alpha -> tagged false from sessions.code_mode = NULL.
      const r2 = await app.request("/api/graphs/record", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(wireSnapshot("g-std", { ownerSession: "std@alpha" })),
      });
      expect(r2.status).toBe(200);

      // 3. Omitted codeMode for unknown/daemon session -> tagged null (unrecorded, never fabricated).
      const r3 = await app.request("/api/graphs/record", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(wireSnapshot("g-unrec", { ownerSession: "daemon:edg" })),
      });
      expect(r3.status).toBe(200);

      // Verify GET /:graphId exposes codeMode and GET -> POST replay is idempotent.
      const g1Res = await app.request("/api/graphs/g-cm");
      const g1Wire = (await g1Res.json()) as { graph: { codeMode: boolean | null } };
      expect(g1Wire.graph.codeMode).toBe(true);
      const replay1 = await app.request("/api/graphs/record", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(g1Wire),
      });
      expect(replay1.status).toBe(200);
      expect(await replay1.json()).toEqual({ ok: true, outcome: "replay" });

      // Conflicting explicit codeMode on same graphId returns 409 graph_identity.
      const conflictRes = await app.request("/api/graphs/record", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(wireSnapshot("g-cm", { ownerSession: "cm@alpha", codeMode: false })),
      });
      expect(conflictRes.status).toBe(409);

      // Invalid codeMode type returns 400.
      const badType = await app.request("/api/graphs/record", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(wireSnapshot("g-bad", { codeMode: "yes" })),
      });
      expect(badType.status).toBe(400);

      // Verify GET /api/graphs/summary reports factual byCodeMode split in canonical order.
      const sumRes = await app.request("/api/graphs/summary");
      expect(sumRes.status).toBe(200);
      const sum = (await sumRes.json()) as {
        graphs: number;
        filters: { rig: string | null; seat: string | null; codeMode: string | null };
        byCodeMode: { codeMode: string; graphs: number; executions: number; certificates: number }[];
      };
      expect(sum.graphs).toBe(3);
      expect(sum.filters.codeMode).toBeNull();
      expect(sum.byCodeMode.map((b) => ({ codeMode: b.codeMode, graphs: b.graphs, executions: b.executions, certificates: b.certificates }))).toEqual([
        { codeMode: "code_mode", graphs: 1, executions: 1, certificates: 1 },
        { codeMode: "standard", graphs: 1, executions: 1, certificates: 1 },
        { codeMode: "unrecorded", graphs: 1, executions: 1, certificates: 1 },
      ]);

      // Verify ?code_mode=code_mode filter returns ONLY the code_mode graph.
      const cmOnlyRes = await app.request("/api/graphs/summary?code_mode=code_mode");
      expect(cmOnlyRes.status).toBe(200);
      const cmOnly = (await cmOnlyRes.json()) as {
        graphs: number;
        filters: { codeMode: string | null };
        byCodeMode: { codeMode: string; graphs: number }[];
      };
      expect(cmOnly.graphs).toBe(1);
      expect(cmOnly.filters.codeMode).toBe("code_mode");
      expect(cmOnly.byCodeMode.map((b) => b.codeMode)).toEqual(["code_mode"]);

      // Verify invalid ?code_mode=bogus returns 400.
      const badFilter = await app.request("/api/graphs/summary?code_mode=bogus");
      expect(badFilter.status).toBe(400);
    } finally {
      db.close();
    }
  });

  it("domain summarizeEdgGraphs & parseEdgSummaryQueryEntries filter strictly by code_mode (code_mode|standard|unrecorded)", () => {
    const store = new InMemoryEdgGraphStore();
    for (const [id, cm] of [
      ["d1", true],
      ["d2", false],
      ["d3", null],
    ] as const) {
      const { specJson, graphHash } = validSpec(id);
      store.insertGraph({
        graphId: id,
        graphHash,
        scope: { kind: "in_seat" },
        rigId: "alpha",
        ownerSession: `${id}@alpha`,
        workflowInstanceId: null,
        rootQitemId: null,
        specJson,
        status: { kind: "completed" },
        codeMode: cm,
        createdAt: timeTextOf("2026-12-15T16:00:00.000Z"),
        updatedAt: timeTextOf("2026-12-15T16:00:00.000Z"),
      });
    }

    const filter = parseEdgSummaryQueryEntries([["code_mode", "standard"]], "2026-12-15T16:30:00.000Z");
    const report = summarizeEdgGraphs(store, filter);
    expect(report.graphs).toBe(1);
    expect(report.filters.codeMode).toBe("standard");
    expect(report.byCodeMode).toHaveLength(1);
    expect(report.byCodeMode[0]?.codeMode).toBe("standard");

    expect(() =>
      parseEdgSummaryQueryEntries([["code_mode", "on"]], "2026-12-15T16:30:00.000Z"),
    ).toThrow(/code_mode/);
  });

  it("F2: POST /api/graphs/record preserves oldGraph.codeMode on pre-156 NULL replay/completion and after seat code_mode relaunch (never 409)", async () => {
    const db = createFullTestDb();
    try {
      db.prepare(`INSERT INTO rigs (id, name, created_at) VALUES ('rig-a', 'alpha', '2026-12-15T00:00:00Z')`).run();
      db.prepare(`INSERT INTO nodes (id, rig_id, logical_id, role, runtime, created_at) VALUES ('node-1', 'rig-a', 'impl', 'impl', 'claude-code', '2026-12-15T00:00:00Z')`).run();
      db.prepare(`INSERT INTO sessions (id, node_id, session_name, status, code_mode, created_at) VALUES ('sess-1', 'node-1', 'impl@alpha', 'running', NULL, '2026-12-15T00:00:00Z')`).run();

      // Scenario 1: Pre-156 active row with code_mode=NULL + matching session row with code_mode=NULL (standard).
      const preSpec = validSpec("g-pre-156");
      db.prepare(
        `INSERT INTO edg_graphs (graph_id, graph_hash, scope, rig_id, owner_session, workflow_instance_id, root_qitem_id, spec_json, status, code_mode, created_at, updated_at)
         VALUES (?, ?, 'in_seat', 'alpha', 'impl@alpha', NULL, NULL, ?, 'active', NULL, '2026-12-15T16:00:00.000Z', '2026-12-15T16:00:00.000Z')`,
      ).run("g-pre-156", preSpec.graphHash, preSpec.specJson);

      const { app } = createTestApp(db);

      // Completing g-pre-156 while omitting codeMode (exact EdgHttpReporter wire shape) MUST succeed 200 and preserve NULL!
      const preComplete = await app.request("/api/graphs/record", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(wireSnapshot("g-pre-156", { ownerSession: "impl@alpha", status: "completed" })),
      });
      expect(preComplete.status).toBe(200);
      expect(await preComplete.json()).toEqual({ ok: true, outcome: "recorded" });
      const preRead = (await (await app.request("/api/graphs/g-pre-156")).json()) as { graph: { codeMode: boolean | null; status: string } };
      expect(preRead.graph.status).toBe("completed");
      expect(preRead.graph.codeMode).toBeNull();

      // Scenario 2: Graph recorded active while impl@alpha had sessions.code_mode=NULL (stored false),
      // then impl@alpha relaunches with sessions.code_mode=1, then `rig graph resume` posts completion omitting codeMode.
      const resInit = await app.request("/api/graphs/record", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(wireSnapshot("g-relaunch", { ownerSession: "impl@alpha", status: "active" })),
      });
      expect(resInit.status).toBe(200);
      const beforeRelaunch = (await (await app.request("/api/graphs/g-relaunch")).json()) as { graph: { codeMode: boolean | null } };
      expect(beforeRelaunch.graph.codeMode).toBe(false);

      // Seat relaunches with Code Mode ON (newer session row with code_mode=1).
      db.prepare(`INSERT INTO sessions (id, node_id, session_name, status, code_mode, created_at) VALUES ('sess-2', 'node-1', 'impl@alpha', 'running', 1, '2026-12-15T16:05:00Z')`).run();
      expect(resolveSessionCodeModeForEdg(db, "impl@alpha")).toBe(true);

      const resComplete = await app.request("/api/graphs/record", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(wireSnapshot("g-relaunch", { ownerSession: "impl@alpha", status: "completed" })),
      });
      expect(resComplete.status).toBe(200);
      expect(await resComplete.json()).toEqual({ ok: true, outcome: "recorded" });
      const afterRelaunch = (await (await app.request("/api/graphs/g-relaunch")).json()) as { graph: { codeMode: boolean | null; status: string } };
      expect(afterRelaunch.graph.status).toBe("completed");
      expect(afterRelaunch.graph.codeMode).toBe(false);

      // Explicit conflicting codeMode MUST still return 409 graph_identity!
      const explicitConflict = await app.request("/api/graphs/record", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(wireSnapshot("g-relaunch", { ownerSession: "impl@alpha", status: "completed", codeMode: true })),
      });
      expect(explicitConflict.status).toBe(409);
    } finally {
      db.close();
    }
  });
});
