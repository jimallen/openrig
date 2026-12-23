// workspaces-aw5h9 (EDG P2d, lane wide): RED-first conformance tests for factual EDG summary
// aggregation (RFC §7.1) over GET /api/graphs/summary — bypasses by boundary, guard-miss fallbacks,
// resumes (attempt > 1), Jev selector calls & honest measured/unmeasured tokens, per-rig/seat/window
// filtering & breakdown, input validation, and zero synthetic "tokens saved" fields.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { validateGraph } from "../src/domain/edg/edg-validator.js";
import type { EdgGraphSnapshotWire } from "../src/edg-surface.js";
import { graphRoutes } from "../src/routes/graphs.js";
import { parseInstant } from "../src/domain/time-values.js";
import { SqliteEdgGraphStore } from "../src/adapters/sqlite-edg-graph-store.js";
import { Hono } from "hono";

const raw = { version: 1, graph_id: "g", nodes: [{ id: "n", kind: "exec", argv: ["true"] }] };
const checked = validateGraph(raw);
if (!checked.ok) throw new Error("fixture graph refused");

function makeSnapshot(opts: {
  graphId: string;
  rigId: string | null;
  ownerSession: string | null;
  scope?: "in_seat" | "workflow" | "queue_continuation";
  status?: "active" | "completed" | "aborted_fallback" | "failed";
  createdAt: string;
  updatedAt?: string;
  executions: {
    executionId: string;
    attempt: number;
    status: "running" | "ok" | "failed" | "skipped" | "timeout";
    startedAt: string;
    finishedAt?: string | null;
  }[];
  certificates: {
    certId: string;
    bypassedBoundary: "in_seat_turn" | "daemon_workflow_step" | "seat_wakeup";
    selectorKind: "deterministic" | "jev";
    selectorTokens: number | "unmeasured";
    createdAt: string;
  }[];
}): EdgGraphSnapshotWire {
  const graphRaw = { ...raw, graph_id: opts.graphId };
  const c = validateGraph(graphRaw);
  if (!c.ok) throw new Error(`fixture graph ${opts.graphId} refused`);
  return {
    graph: {
      graphId: opts.graphId,
      graphHash: c.spec.graphHash,
      scope: opts.scope ?? "in_seat",
      rigId: opts.rigId,
      ownerSession: opts.ownerSession,
      workflowInstanceId: null,
      rootQitemId: null,
      specJson: JSON.stringify(graphRaw),
      status: opts.status ?? "completed",
      createdAt: opts.createdAt,
      updatedAt: opts.updatedAt ?? opts.createdAt,
    },
    executions: opts.executions.map((e) => ({
      executionId: e.executionId,
      graphId: opts.graphId,
      nodeId: "n",
      attempt: e.attempt,
      status: e.status,
      exitCode: e.status === "ok" ? 0 : e.status === "failed" ? 1 : null,
      stdoutTail: "",
      stderrTail: "",
      spillPath: null,
      receiptHash: "a".repeat(64),
      startedAt: e.startedAt,
      finishedAt: e.finishedAt === undefined ? e.startedAt : e.finishedAt,
    })),
    certificates: opts.certificates.map((cert) => ({
      certId: cert.certId,
      graphId: opts.graphId,
      graphHash: c.spec.graphHash,
      nodeId: "n",
      predReceiptHashesJson: "[]",
      exactArgsHash: "c".repeat(64),
      receiptHash: "a".repeat(64),
      bypassedBoundary: cert.bypassedBoundary,
      selectorKind: cert.selectorKind,
      selectorTokens: cert.selectorTokens,
      createdAt: cert.createdAt,
    })),
  };
}

function mountDeterministicGraphsApp(db: ReturnType<typeof createFullTestDb>, fixedNowIso: string): Hono {
  const app: Hono = new Hono();
  app.route("/api/graphs", graphRoutes(new SqliteEdgGraphStore(db), { clock: { now: () => parseInstant(fixedNowIso) } }));
  return app;
}

describe("EDG P2d — GET /api/graphs/summary factual counts (workspaces-aw5h9)", () => {
  it("aggregates bypasses by all 3 boundaries, guard-miss fallbacks, resumes (attempt>1), Jev calls & measured/unmeasured tokens, and per-rig/seat breakdown without synthetic savings", async () => {
    const db = createFullTestDb();
    try {
      const app = mountDeterministicGraphsApp(db, "2026-12-15T12:00:00.000Z");
      const post = (body: EdgGraphSnapshotWire) =>
        app.request("/api/graphs/record", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });

      // Graph 1: rig-alpha / impl@alpha — in_seat_turn (deterministic) + resumed attempt 2 + Jev measured 420 tokens
      const g1 = makeSnapshot({
        graphId: "g1",
        rigId: "rig-alpha",
        ownerSession: "impl@alpha",
        status: "completed",
        createdAt: "2026-12-15T11:10:00.000Z",
        updatedAt: "2026-12-15T11:20:00.000Z",
        executions: [
          { executionId: "g1-e1", attempt: 1, status: "failed", startedAt: "2026-12-15T11:10:00.000Z" },
          { executionId: "g1-e2", attempt: 2, status: "ok", startedAt: "2026-12-15T11:20:00.000Z" },
        ],
        certificates: [
          { certId: "1".repeat(64), bypassedBoundary: "in_seat_turn", selectorKind: "deterministic", selectorTokens: 0, createdAt: "2026-12-15T11:10:00.000Z" },
          { certId: "2".repeat(64), bypassedBoundary: "in_seat_turn", selectorKind: "jev", selectorTokens: 420, createdAt: "2026-12-15T11:20:00.000Z" },
        ],
      });

      // Graph 2: rig-alpha / daemon:edg — daemon_workflow_step + guard-miss fallback (aborted_fallback) + Jev unmeasured
      const g2 = makeSnapshot({
        graphId: "g2",
        rigId: "rig-alpha",
        ownerSession: "daemon:edg",
        scope: "workflow",
        status: "aborted_fallback",
        createdAt: "2026-12-15T11:30:00.000Z",
        executions: [
          { executionId: "g2-e1", attempt: 1, status: "failed", startedAt: "2026-12-15T11:30:00.000Z" },
        ],
        certificates: [
          { certId: "3".repeat(64), bypassedBoundary: "daemon_workflow_step", selectorKind: "jev", selectorTokens: "unmeasured", createdAt: "2026-12-15T11:30:00.000Z" },
        ],
      });

      // Graph 3: rig-beta / qa@beta — seat_wakeup + deterministic + 2 resumes (attempts 2 and 3)
      const g3 = makeSnapshot({
        graphId: "g3",
        rigId: "rig-beta",
        ownerSession: "qa@beta",
        scope: "queue_continuation",
        status: "completed",
        createdAt: "2026-12-15T08:00:00.000Z",
        updatedAt: "2026-12-15T11:45:00.000Z",
        executions: [
          { executionId: "g3-e1", attempt: 1, status: "failed", startedAt: "2026-12-15T08:00:00.000Z" },
          { executionId: "g3-e2", attempt: 2, status: "failed", startedAt: "2026-12-15T09:00:00.000Z" },
          { executionId: "g3-e3", attempt: 3, status: "ok", startedAt: "2026-12-15T11:45:00.000Z" },
        ],
        certificates: [
          { certId: "4".repeat(64), bypassedBoundary: "seat_wakeup", selectorKind: "deterministic", selectorTokens: 0, createdAt: "2026-12-15T11:45:00.000Z" },
        ],
      });

      // Graph 4: older graph completely outside the 1h window (rig-alpha / impl@alpha)
      const g4 = makeSnapshot({
        graphId: "g4",
        rigId: "rig-alpha",
        ownerSession: "impl@alpha",
        status: "aborted_fallback",
        createdAt: "2026-12-14T00:00:00.000Z",
        executions: [
          { executionId: "g4-e1", attempt: 1, status: "failed", startedAt: "2026-12-14T00:00:00.000Z" },
        ],
        certificates: [
          { certId: "5".repeat(64), bypassedBoundary: "in_seat_turn", selectorKind: "jev", selectorTokens: 900, createdAt: "2026-12-14T00:00:00.000Z" },
        ],
      });

      for (const snap of [g1, g2, g3, g4]) {
        expect((await post(snap)).status).toBe(200);
      }

      // 1. Unfiltered all-time summary
      const allRes = await app.request("/api/graphs/summary");
      expect(allRes.status).toBe(200);
      const all = await allRes.json();
      expect(all).toEqual({
        graphs: 4,
        executions: 7,
        certificates: 5,
        fallbackGraphs: 2,
        guardMissFallbacks: 0,
        fallbacksByCause: { unknown: 2 }, // workspaces-q082e: posted without a cause (older reporter): unknown, never a guard miss
        resumes: 3,
        bypassesByBoundary: {
          in_seat_turn: 3,
          daemon_workflow_step: 1,
          seat_wakeup: 1,
        },
        jevSelectorCalls: 3,
        jevSelectorTokens: { measured: 1320, unmeasuredCalls: 1 },
        codeModeSessionFlagShare: 0,
        codeModeShare: 0,
        codeModeShareCoverage: { status: "complete", verifiedGraphs: 0, unverifiableGraphs: 0 },
        codeExec: null,
        codeExecAvailability: "unavailable",
        codexNativeExec: null,
        codexNativeExecAvailability: "unavailable",
        codexRolloutUncoveredSeats: 0,
        claudeNativeRepl: null,
        claudeNativeReplAvailability: "unavailable",
        claudeTranscriptUncoveredSeats: 0,
        graphShape: { measuredGraphs: 4, unmeasuredGraphs: 0, singleNodeGraphs: 4, singleNodeGraphShare: 1, avgNodesPerGraph: 1 },
        window: { since: null, until: null, windowHours: null },
        filters: { rig: null, seat: null, codeMode: null },
        byCodeMode: [
          {
            codeMode: "unrecorded",
            graphs: 4,
            executions: 7,
            certificates: 5,
            fallbackGraphs: 2,
            guardMissFallbacks: 0,
            fallbacksByCause: { unknown: 2 }, // workspaces-q082e: posted without a cause (older reporter): unknown, never a guard miss
            resumes: 3,
            bypassesByBoundary: {
              in_seat_turn: 3,
              daemon_workflow_step: 1,
              seat_wakeup: 1,
            },
            jevSelectorCalls: 3,
            jevSelectorTokens: { measured: 1320, unmeasuredCalls: 1 },
            graphShape: { measuredGraphs: 4, unmeasuredGraphs: 0, singleNodeGraphs: 4, singleNodeGraphShare: 1, avgNodesPerGraph: 1 },
          },
        ],
        byRigSeat: [
          {
            rigId: "rig-alpha",
            ownerSession: "daemon:edg",
            graphs: 1,
            executions: 1,
            certificates: 1,
            fallbackGraphs: 1,
            guardMissFallbacks: 0,
            fallbacksByCause: { unknown: 1 }, // workspaces-q082e: posted without a cause (older reporter): unknown, never a guard miss
            resumes: 0,
            bypassesByBoundary: { daemon_workflow_step: 1 },
            jevSelectorCalls: 1,
            jevSelectorTokens: { measured: 0, unmeasuredCalls: 1 },
            codeExec: null,
            codexNativeExec: null,
            codexRolloutCoverage: null,
            claudeNativeRepl: null,
            claudeTranscriptCoverage: null,
            graphShape: { measuredGraphs: 1, unmeasuredGraphs: 0, singleNodeGraphs: 1, singleNodeGraphShare: 1, avgNodesPerGraph: 1 },
          },
          {
            rigId: "rig-alpha",
            ownerSession: "impl@alpha",
            graphs: 2,
            executions: 3,
            certificates: 3,
            fallbackGraphs: 1,
            guardMissFallbacks: 0,
            fallbacksByCause: { unknown: 1 }, // workspaces-q082e: posted without a cause (older reporter): unknown, never a guard miss
            resumes: 1,
            bypassesByBoundary: { in_seat_turn: 3 },
            jevSelectorCalls: 2,
            jevSelectorTokens: { measured: 1320, unmeasuredCalls: 0 },
            codeExec: null,
            codexNativeExec: null,
            codexRolloutCoverage: null,
            claudeNativeRepl: null,
            claudeTranscriptCoverage: null,
            graphShape: { measuredGraphs: 2, unmeasuredGraphs: 0, singleNodeGraphs: 2, singleNodeGraphShare: 1, avgNodesPerGraph: 1 },
          },
          {
            rigId: "rig-beta",
            ownerSession: "qa@beta",
            graphs: 1,
            executions: 3,
            certificates: 1,
            fallbackGraphs: 0,
            guardMissFallbacks: 0,
            fallbacksByCause: {},
            resumes: 2,
            bypassesByBoundary: { seat_wakeup: 1 },
            jevSelectorCalls: 0,
            jevSelectorTokens: { measured: 0, unmeasuredCalls: 0 },
            codeExec: null,
            codexNativeExec: null,
            codexRolloutCoverage: null,
            claudeNativeRepl: null,
            claudeTranscriptCoverage: null,
            graphShape: { measuredGraphs: 1, unmeasuredGraphs: 0, singleNodeGraphs: 1, singleNodeGraphShare: 1, avgNodesPerGraph: 1 },
          },
        ],
      });
      // RFC §7.1: never fabricate synthetic "tokens saved"
      const serialized = JSON.stringify(all).toLowerCase();
      expect(serialized).not.toContain("tokenssaved");
      expect(serialized).not.toContain("tokens_saved");
      expect(serialized).not.toContain("savings");

      // 2. Window filter (?window_hours=1 from 12:00Z -> [11:00Z, ∞)):
      //    g4 excluded completely; g3 counts ONLY attempt 3 (11:45Z), NOT attempts 1-2 (08:00Z/09:00Z)!
      const winRes = await app.request("/api/graphs/summary?window_hours=1");
      expect(winRes.status).toBe(200);
      const win = await winRes.json();
      expect(win).toMatchObject({
        graphs: 3,
        executions: 4, // g1-e1, g1-e2, g2-e1, g3-e3
        certificates: 4,
        fallbackGraphs: 1, // g2 only (g4 excluded)
        guardMissFallbacks: 0,
        fallbacksByCause: { unknown: 1 }, // workspaces-q082e: posted without a cause (older reporter): unknown, never a guard miss
        resumes: 2, // g1-e2 and g3-e3 only
        bypassesByBoundary: { in_seat_turn: 2, daemon_workflow_step: 1, seat_wakeup: 1 },
        jevSelectorCalls: 2,
        jevSelectorTokens: { measured: 420, unmeasuredCalls: 1 },
        window: { since: "2026-12-15T11:00:00.000Z", until: null, windowHours: 1 },
        filters: { rig: null, seat: null },
      });

      // 3. Rig-only filter (kills M1: excludes rig-beta while keeping both rig-alpha seats)
      const rigOnlyRes = await app.request("/api/graphs/summary?rig=rig-alpha");
      expect(rigOnlyRes.status).toBe(200);
      expect(await rigOnlyRes.json()).toMatchObject({
        graphs: 3,
        executions: 4,
        certificates: 4,
        fallbackGraphs: 2,
        guardMissFallbacks: 0,
        fallbacksByCause: { unknown: 2 }, // workspaces-q082e: posted without a cause (older reporter): unknown, never a guard miss
        resumes: 1,
        filters: { rig: "rig-alpha", seat: null },
      });

      // 4. Seat-only filter (kills M2: excludes daemon:edg & qa@beta while keeping g1 + g4 for impl@alpha)
      const seatOnlyRes = await app.request("/api/graphs/summary?seat=impl%40alpha");
      expect(seatOnlyRes.status).toBe(200);
      expect(await seatOnlyRes.json()).toMatchObject({
        graphs: 2,
        executions: 3,
        certificates: 3,
        fallbackGraphs: 1,
        guardMissFallbacks: 0,
        fallbacksByCause: { unknown: 1 }, // workspaces-q082e: posted without a cause (older reporter): unknown, never a guard miss
        resumes: 1,
        filters: { rig: null, seat: "impl@alpha" },
      });

      // 5. Upper-bound `until` filter (kills M4: excludes g1-e2 at 11:20Z while keeping g1-e1 at 11:10Z)
      const untilRes = await app.request(
        "/api/graphs/summary?rig=rig-alpha&seat=impl%40alpha&since=2026-12-15T11:05:00.000Z&until=2026-12-15T11:15:00.000Z",
      );
      expect(untilRes.status).toBe(200);
      expect(await untilRes.json()).toMatchObject({
        graphs: 1,
        executions: 1,
        certificates: 1,
        resumes: 0,
        jevSelectorCalls: 0,
      });

      // 6. Fallback-window pin (kills M6: aborted_fallback whose updatedAt is AFTER `until` must not count as fallback in earlier window)
      const g5FallbackLater = makeSnapshot({
        graphId: "g5",
        rigId: "rig-gamma",
        ownerSession: "dev@gamma",
        status: "aborted_fallback",
        createdAt: "2026-12-15T10:00:00.000Z",
        updatedAt: "2026-12-15T11:50:00.000Z",
        executions: [
          { executionId: "g5-e1", attempt: 1, status: "failed", startedAt: "2026-12-15T10:00:00.000Z" },
        ],
        certificates: [],
      });
      expect((await post(g5FallbackLater)).status).toBe(200);
      const earlyWindow = await app.request(
        "/api/graphs/summary?rig=rig-gamma&since=2026-12-15T09:55:00.000Z&until=2026-12-15T10:10:00.000Z",
      );
      expect(earlyWindow.status).toBe(200);
      expect(await earlyWindow.json()).toMatchObject({
        graphs: 1,
        executions: 1,
        fallbackGraphs: 0,
        guardMissFallbacks: 0,
        fallbacksByCause: {},
      });

      // 7. Rig + seat + since/until filter
      const rigSeatRes = await app.request(
        "/api/graphs/summary?rig=rig-alpha&seat=impl%40alpha&since=2026-12-15T11:15:00.000Z&until=2026-12-15T11:25:00.000Z",
      );
      expect(rigSeatRes.status).toBe(200);
      const rigSeat = await rigSeatRes.json();
      expect(rigSeat).toEqual({
        graphs: 1,
        executions: 1, // only g1-e2 at 11:20Z
        certificates: 1, // only cert 2 at 11:20Z
        fallbackGraphs: 0,
        guardMissFallbacks: 0,
        fallbacksByCause: {},
        resumes: 1,
        bypassesByBoundary: { in_seat_turn: 1 },
        jevSelectorCalls: 1,
        jevSelectorTokens: { measured: 420, unmeasuredCalls: 0 },
        codeModeSessionFlagShare: 0,
        codeModeShare: 0,
        codeModeShareCoverage: { status: "complete", verifiedGraphs: 0, unverifiableGraphs: 0 },
        codeExec: null,
        codeExecAvailability: "unavailable",
        codexNativeExec: null,
        codexNativeExecAvailability: "unavailable",
        codexRolloutUncoveredSeats: 0,
        claudeNativeRepl: null,
        claudeNativeReplAvailability: "unavailable",
        claudeTranscriptUncoveredSeats: 0,
        graphShape: { measuredGraphs: 1, unmeasuredGraphs: 0, singleNodeGraphs: 1, singleNodeGraphShare: 1, avgNodesPerGraph: 1 },
        window: { since: "2026-12-15T11:15:00.000Z", until: "2026-12-15T11:25:00.000Z", windowHours: null },
        filters: { rig: "rig-alpha", seat: "impl@alpha", codeMode: null },
        byCodeMode: [
          {
            codeMode: "unrecorded",
            graphs: 1,
            executions: 1,
            certificates: 1,
            fallbackGraphs: 0,
            guardMissFallbacks: 0,
            fallbacksByCause: {},
            resumes: 1,
            bypassesByBoundary: { in_seat_turn: 1 },
            jevSelectorCalls: 1,
            jevSelectorTokens: { measured: 420, unmeasuredCalls: 0 },
            graphShape: { measuredGraphs: 1, unmeasuredGraphs: 0, singleNodeGraphs: 1, singleNodeGraphShare: 1, avgNodesPerGraph: 1 },
          },
        ],
        byRigSeat: [
          {
            rigId: "rig-alpha",
            ownerSession: "impl@alpha",
            graphs: 1,
            executions: 1,
            certificates: 1,
            fallbackGraphs: 0,
            guardMissFallbacks: 0,
            fallbacksByCause: {},
            resumes: 1,
            bypassesByBoundary: { in_seat_turn: 1 },
            jevSelectorCalls: 1,
            jevSelectorTokens: { measured: 420, unmeasuredCalls: 0 },
            codeExec: null,
            codexNativeExec: null,
            codexRolloutCoverage: null,
            claudeNativeRepl: null,
            claudeTranscriptCoverage: null,
            graphShape: { measuredGraphs: 1, unmeasuredGraphs: 0, singleNodeGraphs: 1, singleNodeGraphShare: 1, avgNodesPerGraph: 1 },
          },
        ],
      });
    } finally {
      db.close();
    }
  });

  it("refuses malformed query parameters with HTTP 400 and preserves production app boundaries", async () => {
    const db = createFullTestDb();
    try {
      const { app } = createTestApp(db);
      for (const badQuery of [
        "window_hours=0",
        "window_hours=-2",
        "window_hours=abc",
        "window_hours=0x10",
        "window_hours=1e2",
        "window_hours=1e30",
        "window_hours=999999999999",
        "since=not-a-date",
        "since=1",
        "since=hello%201",
        "since=2026-02-30T00:00:00Z",
        "since=2026-12-15T11:00:00",
        "until=not-a-date",
        "until=2026-02-30T00:00:00Z",
        "until=2026-12-15T11:00:00",
        "window_hours=1&since=2026-12-15T00:00:00.000Z",
        "window_hours=1&until=2026-12-15T18:00:00.000Z",
        "since=2026-12-15T12:00:00.000Z&until=2026-12-15T12:00:00.000Z",
        "since=2026-12-15T13:00:00.000Z&until=2026-12-15T12:00:00.000Z",
        "rig=",
        "seat=%20%20",
        // F3: unknown and duplicate query parameters MUST be refused with HTTP 400 (never silently ignored!)
        "window=1h",
        "rig_id=rig-other",
        "rig=rig-a&rig=rig-other",
        "seat=a@r&seat=b@r",
        "since=2026-12-15T10:00:00Z&since=2026-12-15T11:00:00Z",
      ]) {
        const res = await app.request(`/api/graphs/summary?${badQuery}`);
        expect(res.status, `expected 400 for ?${badQuery}`).toBe(400);
        const body = (await res.json()) as { error?: unknown };
        expect(typeof body.error).toBe("string");
      }

      // F2 positive pin: explicit timezone offset normalizes cleanly to UTC ISO-8601
      const tzRes = await app.request("/api/graphs/summary?since=2026-12-15T12:00:00%2B01:00");
      expect(tzRes.status).toBe(200);
      expect(await tzRes.json()).toMatchObject({
        window: { since: "2026-12-15T11:00:00.000Z", until: null, windowHours: null },
      });
    } finally {
      db.close();
    }
  });

  it("F1 multi-step resume pin & verify-qa boundary pins (since-inclusive, until-exclusive, updatedAt-in-window)", async () => {
    const db = createFullTestDb();
    try {
      const app = mountDeterministicGraphsApp(db, "2026-12-15T12:00:00.000Z");
      const post = (body: unknown) =>
        app.request("/api/graphs/record", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });

      // F1: 3-node graph (s1, s2, s3) with 1 attempt-1 failure (s1) + 1 resume (attempt 2 across all 3 nodes)
      // MUST report resumes: 1 (NOT 3!), and adding a 2nd resume (attempt 3 across 2 nodes) -> resumes: 2!
      const multiRaw = {
        version: 1,
        graph_id: "g-multi-resume",
        nodes: [
          { id: "s1", kind: "exec", argv: ["true"] },
          { id: "s2", kind: "exec", argv: ["true"], depends_on: ["s1"], guard: { op: "exit_code", node: "s1", eq: 0 } },
          { id: "s3", kind: "exec", argv: ["true"], depends_on: ["s2"], guard: { op: "exit_code", node: "s2", eq: 0 } },
        ],
      };
      const multiChecked = validateGraph(multiRaw);
      if (!multiChecked.ok) throw new Error("multi-node fixture refused");
      const multiSnap: EdgGraphSnapshotWire = {
        graph: {
          graphId: "g-multi-resume",
          graphHash: multiChecked.spec.graphHash,
          scope: "in_seat",
          rigId: "rig-multi",
          ownerSession: "impl@multi",
          workflowInstanceId: null,
          rootQitemId: null,
          specJson: JSON.stringify(multiRaw),
          status: "completed",
          createdAt: "2026-12-15T11:00:00.000Z",
          updatedAt: "2026-12-15T11:30:00.000Z",
        },
        executions: [
          { executionId: "m-1", graphId: "g-multi-resume", nodeId: "s1", attempt: 1, status: "failed", exitCode: 1, stdoutTail: "", stderrTail: "", spillPath: null, receiptHash: "a".repeat(64), startedAt: "2026-12-15T11:00:00.000Z", finishedAt: "2026-12-15T11:01:00.000Z" },
          { executionId: "m-2a", graphId: "g-multi-resume", nodeId: "s1", attempt: 2, status: "ok", exitCode: 0, stdoutTail: "", stderrTail: "", spillPath: null, receiptHash: "a".repeat(64), startedAt: "2026-12-15T11:10:00.000Z", finishedAt: "2026-12-15T11:10:01.000Z" },
          { executionId: "m-2b", graphId: "g-multi-resume", nodeId: "s2", attempt: 2, status: "ok", exitCode: 0, stdoutTail: "", stderrTail: "", spillPath: null, receiptHash: "a".repeat(64), startedAt: "2026-12-15T11:10:02.000Z", finishedAt: "2026-12-15T11:10:03.000Z" },
          { executionId: "m-2c", graphId: "g-multi-resume", nodeId: "s3", attempt: 2, status: "ok", exitCode: 0, stdoutTail: "", stderrTail: "", spillPath: null, receiptHash: "a".repeat(64), startedAt: "2026-12-15T11:10:04.000Z", finishedAt: "2026-12-15T11:10:05.000Z" },
        ],
        certificates: [],
      };
      expect((await post(multiSnap)).status).toBe(200);
      expect(await (await app.request("/api/graphs/summary?rig=rig-multi")).json()).toMatchObject({
        graphs: 1,
        executions: 4,
        resumes: 1,
      });

      // Exact boundary pins (kills M1-since-inclusive and M2-until-exclusive):
      // m-1 startedAt === 11:00:00Z (inclusive lower bound -> INCLUDED)
      // m-2a startedAt === 11:10:00Z (exclusive upper bound -> EXCLUDED)
      expect(
        await (
          await app.request(
            "/api/graphs/summary?rig=rig-multi&since=2026-12-15T11:00:00.000Z&until=2026-12-15T11:10:00.000Z",
          )
        ).json(),
      ).toMatchObject({
        graphs: 1,
        executions: 1, // ONLY m-1 at exact since; m-2a at exact until excluded!
        resumes: 0,
      });

      // updatedAt-in-window pin (kills M5-updatedAt-window):
      // Graph created BEFORE since with 0 execs/certs inside window, whose updatedAt IS inside [11:25Z, 11:35Z)
      const updatedOnly = makeSnapshot({
        graphId: "g-updated-only",
        rigId: "rig-upd",
        ownerSession: "impl@upd",
        status: "completed",
        createdAt: "2026-12-15T09:00:00.000Z",
        updatedAt: "2026-12-15T11:30:00.000Z",
        executions: [
          { executionId: "u-1", attempt: 1, status: "ok", startedAt: "2026-12-15T09:00:00.000Z" },
        ],
        certificates: [],
      });
      expect((await post(updatedOnly)).status).toBe(200);
      expect(
        await (
          await app.request(
            "/api/graphs/summary?rig=rig-upd&since=2026-12-15T11:25:00.000Z&until=2026-12-15T11:35:00.000Z",
          )
        ).json(),
      ).toMatchObject({
        graphs: 1,
        executions: 0,
      });
    } finally {
      db.close();
    }
  });

  it("positional census: domain/edg/edg-summary.ts is pure (zero I/O or ambient clock) and routes/graphs.ts delegates /summary cleanly", () => {
    const root = path.resolve(import.meta.dirname, "..");
    const summarySrc = readFileSync(path.join(root, "src/domain/edg/edg-summary.ts"), "utf8");
    expect(summarySrc).not.toMatch(/from\s+["']node:(?:fs|child_process|http|net)/);
    expect(summarySrc).not.toMatch(/better-sqlite3/);
    expect(summarySrc).not.toMatch(/process\.env/);
    expect(summarySrc).not.toMatch(/Date\.now\s*\(/);
    expect(summarySrc).not.toMatch(/new Date\(\s*\)/);
    expect(summarySrc.toLowerCase()).not.toMatch(/tokens_saved|tokenssaved/);

    const routesSrc = readFileSync(path.join(root, "src/routes/graphs.ts"), "utf8");
    const summaryHandlerIdx = routesSrc.indexOf('app.get("/summary"');
    const getByIdIdx = routesSrc.indexOf('app.get("/:graphId"');
    expect(summaryHandlerIdx).toBeGreaterThan(-1);
    expect(getByIdIdx).toBeGreaterThan(summaryHandlerIdx);
    const summaryBlock = routesSrc.slice(summaryHandlerIdx, getByIdIdx);
    expect(summaryBlock).toContain("parseEdgSummaryQueryEntries");
    expect(summaryBlock).toContain("summarizeEdgGraphs");
    expect(summaryBlock).not.toContain("listExecutions");
    expect(summaryBlock).not.toContain("listCertificates");
    expect(summaryBlock).not.toContain("aborted_fallback");
  });
});

describe("workspaces-q082e: a graph recorded without a rig is owned by its seat's rig", () => {
  it("RED: an in-seat graph (rigId null) of build-impl2@openrig is found by rig=openrig", async () => {
    const db = createFullTestDb();
    const app = mountDeterministicGraphsApp(db, "2026-12-15T12:00:00.000Z");
    const snap = makeSnapshot({ graphId: "q-rig", rigId: null, ownerSession: "build-impl2@openrig", createdAt: "2026-12-15T11:00:00.000Z", executions: [], certificates: [] });
    const posted = await app.request("/api/graphs/record", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(snap) });
    expect(posted.status).toBe(200);
    const summary: unknown = await (await app.request("/api/graphs/summary?rig=openrig")).json();
    expect(summary).toMatchObject({ graphs: 1, byRigSeat: [expect.objectContaining({ rigId: "openrig", ownerSession: "build-impl2@openrig" })] });
  });
});
