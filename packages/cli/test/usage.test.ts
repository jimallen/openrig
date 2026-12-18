// 51-08 A4 — `rig usage` CLI (plan-lock rev-1, PM decision 4: the SAME projection
// serves CLI + HTTP). Param-faithful daemon-backed grammar per the provider.ts
// precedent: values must ARRIVE at the route (option-parity doctrine), --json is
// verbatim, and the human render keeps the honest-unknown rail explicit.
// RED-first: written before commands/usage.ts existed.
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import { must } from "./helpers/must.js";
import { stubChildProcess } from "./helpers/stub-child-process.js";
import http from "node:http";
import { usageCommand } from "../src/commands/usage.js";
import { DaemonClient } from "../src/client.js";
import { STATE_FILE, type LifecycleDeps, type DaemonState } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";

function mockLifecycleDeps(overrides?: Partial<LifecycleDeps>): LifecycleDeps {
  return { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
    spawn: vi.fn(() => stubChildProcess({ pid: 1, unref: vi.fn() })),
    fetch: vi.fn(() => Promise.resolve({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn(() => null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn(() => false),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
    ...overrides,
  };
}
function runningDeps(port: number): StatusDeps {
  const state: DaemonState = { pid: 123, port, db: "test.sqlite", startedAt: "2026-03-26T00:00:00Z" };
  return {
    lifecycleDeps: mockLifecycleDeps({
      exists: vi.fn((p: string) => p === STATE_FILE),
      readFile: vi.fn((p: string) => (p === STATE_FILE ? JSON.stringify(state) : null)),
      fetch: vi.fn(() => Promise.resolve({ ok: true })),
    }),
    clientFactory: (baseUrl) => new DaemonClient(baseUrl),
  };
}
async function run(args: string[], deps: StatusDeps): Promise<{ logs: string[]; errors: string[]; exitCode: number | undefined }> {
  const logs: string[] = [];
  const errors: string[] = [];
  const origLog = console.log, origErr = console.error, origExit = process.exitCode;
  process.exitCode = undefined;
  console.log = (...a: unknown[]) => logs.push(a.join(" "));
  console.error = (...a: unknown[]) => errors.push(a.join(" "));
  try {
    await usageCommand(deps).parseAsync(["node", "rig", ...args]);
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
  const exitCode = process.exitCode;
  process.exitCode = origExit;
  return { logs, errors, exitCode };
}

const TOP_PAYLOAD = {
  windowHours: 1.5,
  sinceIso: "2026-08-07T10:30:00.000Z",
  ranked: [
    { seatSession: "burner@r", tokensPerHour: 300000, tokensDelta: 600000, resets: 0, spanHours: 2, samples: 3, windows: [] },
  ],
  unknown: [{ seatSession: "stale@r", reason: "no_fresh_samples" }],
  totalRankedSeats: 1,
};
const SERIES_PAYLOAD = { rows: [{ id: 1, lane: "context", seatSession: "a@r", capturedAt: "t1", totalInputTokens: 5 }] };
const EDG_SUMMARY_PAYLOAD = {
  graphs: 3,
  executions: 5,
  certificates: 4,
  fallbackGraphs: 1,
  guardMissFallbacks: 1,
  fallbacksByCause: { guard_miss: 1 },
  resumes: 2,
  bypassesByBoundary: {
    in_seat_turn: 2,
    daemon_workflow_step: 1,
    seat_wakeup: 1,
  },
  jevSelectorCalls: 2,
  jevSelectorTokens: { measured: 420, unmeasuredCalls: 1 },
  window: { since: "2026-12-15T10:30:00.000Z", until: null, windowHours: 1.5 },
  filters: { rig: "openrig", seat: null, codeMode: null },
  byCodeMode: [
    {
      codeMode: "code_mode" as const,
      graphs: 2,
      executions: 4,
      certificates: 3,
      fallbackGraphs: 0,
      guardMissFallbacks: 0,
      fallbacksByCause: {},
      resumes: 2,
      bypassesByBoundary: { in_seat_turn: 2, seat_wakeup: 1 },
      jevSelectorCalls: 1,
      jevSelectorTokens: { measured: 420, unmeasuredCalls: 0 },
    },
    {
      codeMode: "unrecorded" as const,
      graphs: 1,
      executions: 1,
      certificates: 1,
      fallbackGraphs: 1,
      guardMissFallbacks: 1,
      fallbacksByCause: { guard_miss: 1 },
      resumes: 0,
      bypassesByBoundary: { daemon_workflow_step: 1 },
      jevSelectorCalls: 1,
      jevSelectorTokens: { measured: 0, unmeasuredCalls: 1 },
    },
  ],
  byRigSeat: [
    {
      rigId: "openrig",
      ownerSession: "daemon:edg",
      graphs: 1,
      executions: 1,
      certificates: 1,
      fallbackGraphs: 1,
      guardMissFallbacks: 1,
      fallbacksByCause: { guard_miss: 1 },
      resumes: 0,
      bypassesByBoundary: { daemon_workflow_step: 1 },
      jevSelectorCalls: 1,
      jevSelectorTokens: { measured: 0, unmeasuredCalls: 1 },
    },
    {
      rigId: "openrig",
      ownerSession: "impl@openrig",
      graphs: 2,
      executions: 4,
      certificates: 3,
      fallbackGraphs: 0,
      guardMissFallbacks: 0,
      fallbacksByCause: {},
      resumes: 2,
      bypassesByBoundary: { in_seat_turn: 2, seat_wakeup: 1 },
      jevSelectorCalls: 1,
      jevSelectorTokens: { measured: 420, unmeasuredCalls: 0 },
    },
  ],
};

describe("rig usage CLI grammar (daemon-backed)", () => {
  let server: http.Server;
  let port: number;
  const seen: { url: string }[] = [];
  let failure: { status: number; data: Record<string, unknown> } | undefined;

  beforeEach(() => { failure = undefined; });

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      seen.push({ url: req.url ?? "" });
      res.setHeader("content-type", "application/json");
      if (failure) {
        res.statusCode = failure.status;
        res.end(JSON.stringify(failure.data));
        return;
      }
      if ((req.url ?? "").includes("/usage/top")) res.end(JSON.stringify(TOP_PAYLOAD));
      else if ((req.url ?? "").includes("/api/graphs/summary")) res.end(JSON.stringify(EDG_SUMMARY_PAYLOAD));
      else res.end(JSON.stringify(SERIES_PAYLOAD));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => { resolve(); }));
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => server.close());

  it("usage top --window 90m --top 5 --json: the parsed window ARRIVES as window_hours=1.5 and --json is verbatim", async () => {
    seen.length = 0;
    const { logs, exitCode } = await run(["top", "--window", "90m", "--top", "5", "--json"], runningDeps(port));
    expect(exitCode).toBeUndefined();
    const firstUrl = must(seen[0], "first usage top request").url;
    expect(firstUrl).toContain("/api/telemetry/usage/top");
    expect(firstUrl).toContain("window_hours=1.5");
    expect(firstUrl).toContain("top=5");
    expect(JSON.parse(logs.join("\n"))).toEqual(TOP_PAYLOAD); // byte-faithful projection
  });

  it("usage top human render: burner ranked with tokens/hour AND the unknown rail explicit (never 0)", async () => {
    const { logs } = await run(["top", "--window", "1h"], runningDeps(port));
    const out = logs.join("\n");
    expect(out).toContain("burner@r");
    expect(out).toMatch(/300[,.]?000|300k/i);
    expect(out).toContain("stale@r");
    expect(out).toMatch(/no_fresh_samples|unknown/i);
  });

  it("usage series --seat a@r --json passes the seat through and serves rows verbatim", async () => {
    seen.length = 0;
    const { logs } = await run(["series", "--seat", "a@r", "--json"], runningDeps(port));
    const firstUrl = must(seen[0], "first usage series request").url;
    expect(firstUrl).toContain("/api/telemetry/usage/series");
    expect(firstUrl).toContain("seat=a%40r");
    expect(JSON.parse(logs.join("\n"))).toEqual(SERIES_PAYLOAD);
  });

  it("an unparseable --window is a teaching error, exit 1, no request fired", async () => {
    seen.length = 0;
    const { logs, errors, exitCode } = await run(["top", "--window", "soon"], runningDeps(port));
    expect(exitCode).toBe(1);
    expect(logs).toEqual([]);
    expect(errors.join("\n")).toMatch(/--window/);
    expect(errors.join("\n")).toMatch(/1h|90m|2d/); // teaches the accepted forms
    expect(seen.length).toBe(0);
  });

  it("usage edg forwards --rig, --seat, --window (as window_hours), --since, --until to GET /api/graphs/summary and keeps --json verbatim", async () => {
    seen.length = 0;
    const { logs, errors, exitCode } = await run(
      ["edg", "--rig", "openrig", "--seat", "impl@openrig", "--window", "90m", "--json"],
      runningDeps(port),
    );
    expect(exitCode).toBeUndefined();
    expect(errors).toEqual([]);
    const firstUrl = must(seen[0], "first usage edg request").url;
    expect(firstUrl).toContain("/api/graphs/summary");
    expect(firstUrl).toContain("rig=openrig");
    expect(firstUrl).toContain("seat=impl%40openrig");
    expect(firstUrl).toContain("window_hours=1.5");
    expect(JSON.parse(logs.join("\n"))).toEqual(EDG_SUMMARY_PAYLOAD);

    seen.length = 0;
    const r2 = await run(
      ["edg", "--since", "2026-12-15T10:00:00.000Z", "--until", "2026-12-15T12:00:00.000Z", "--json"],
      runningDeps(port),
    );
    expect(r2.exitCode).toBeUndefined();
    const secondUrl = must(seen[0], "second usage edg request").url;
    expect(secondUrl).toContain("since=2026-12-15T10%3A00%3A00.000Z");
    expect(secondUrl).toContain("until=2026-12-15T12%3A00%3A00.000Z");
  });

  it("usage edg human render shows factual bypasses by boundary, fallbacks, resumes, Jev calls & tokens, and per-rig/seat breakdown without synthetic tokens saved", async () => {
    const { logs, errors, exitCode } = await run(["edg", "--rig", "openrig", "--window", "90m"], runningDeps(port));
    expect(exitCode).toBeUndefined();
    expect(errors).toEqual([]);
    const out = logs.join("\n");
    expect(out).toContain("EDG FACTUAL COUNTS");
    expect(out).toContain("in_seat_turn=2");
    expect(out).toContain("daemon_workflow_step=1");
    expect(out).toContain("seat_wakeup=1");
    expect(out).toContain("guard_miss_fallbacks=1");
    expect(out).toContain("resumes=2");
    expect(out).toContain("jev_selector_calls=2");
    expect(out).toContain("420 measured");
    expect(out).toContain("1 unmeasured");
    expect(out).toContain("impl@openrig");
    expect(out).toContain("daemon:edg");
    expect(out.toLowerCase()).not.toContain("tokens saved");
    expect(out.toLowerCase()).not.toContain("tokens_saved");
  });

  it("usage edg rejects invalid --window or conflicting --window + --since before making any request", async () => {
    seen.length = 0;
    const badWin = await run(["edg", "--window", "soon"], runningDeps(port));
    expect(badWin.exitCode).toBe(1);
    expect(badWin.logs).toEqual([]);
    expect(badWin.errors.join("\n")).toMatch(/--window/);
    expect(seen.length).toBe(0);

    const both = await run(["edg", "--window", "1h", "--since", "2026-12-15T00:00:00.000Z"], runningDeps(port));
    expect(both.exitCode).toBe(1);
    expect(both.logs).toEqual([]);
    expect(both.errors.join("\n")).toMatch(/--window.*--since|--since.*--window/);
    expect(seen.length).toBe(0);

    // F3: combining --window with --until MUST also fail fast with exit 1 and 0 requests
    const winUntil = await run(["edg", "--window", "1h", "--until", "2026-12-15T18:00:00.000Z"], runningDeps(port));
    expect(winUntil.exitCode).toBe(1);
    expect(winUntil.logs).toEqual([]);
    expect(winUntil.errors.join("\n")).toMatch(/--window.*--until|--until.*--window/);
    expect(seen.length).toBe(0);
  });

  it("formatEdgSummaryLines renders empty state, unassigned null rig/seat, since/until bounds, and zero synthetic savings", async () => {
    const { formatEdgSummaryLines } = await import("../src/commands/usage.js");
    const emptyLines = formatEdgSummaryLines({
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
      window: { since: "2026-12-15T10:00:00.000Z", until: "2026-12-15T12:00:00.000Z", windowHours: null },
      filters: { rig: "openrig", seat: "qa@openrig", codeMode: null },
      byCodeMode: [],
      byRigSeat: [],
    });
    expect(emptyLines.join("\n")).toContain("2026-12-15T10:00:00.000Z..2026-12-15T12:00:00.000Z");
    expect(emptyLines.join("\n")).toContain("rig=openrig");
    expect(emptyLines.join("\n")).toContain("seat=qa@openrig");
    expect(emptyLines.join("\n")).toContain("no EDG graphs recorded");

    const unassignedLines = formatEdgSummaryLines({
      graphs: 1,
      executions: 1,
      certificates: 1,
      fallbackGraphs: 0,
      guardMissFallbacks: 0,
      fallbacksByCause: {},
      resumes: 0,
      bypassesByBoundary: { in_seat_turn: 1 },
      jevSelectorCalls: 0,
      jevSelectorTokens: { measured: 0, unmeasuredCalls: 0 },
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
          jevSelectorCalls: 0,
          jevSelectorTokens: { measured: 0, unmeasuredCalls: 0 },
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
          jevSelectorCalls: 0,
          jevSelectorTokens: { measured: 0, unmeasuredCalls: 0 },
        },
      ],
    });
    const text = unassignedLines.join("\n");
    expect(text).toContain("all time");
    expect(text).toContain("rig=(unassigned)");
    expect(text).toContain("seat=(unassigned)");
    expect(text).toContain("0 measured");
    expect(text).not.toContain("unmeasured");
    // F1: when all graphs are unrecorded (no code_mode/standard data) and --code-mode is not set,
    // rig usage edg output stays unchanged (no "by code mode:" block).
    expect(text).not.toContain("by code mode:");
    expect(text).not.toContain("code_mode=unrecorded");

    // F1 explicit filter: passing --code-mode unrecorded DOES render the requested bucket.
    const filteredUnrecorded = formatEdgSummaryLines({
      graphs: 1,
      executions: 1,
      certificates: 1,
      fallbackGraphs: 0,
      guardMissFallbacks: 0,
      fallbacksByCause: {},
      resumes: 0,
      bypassesByBoundary: { in_seat_turn: 1 },
      jevSelectorCalls: 0,
      jevSelectorTokens: { measured: 0, unmeasuredCalls: 0 },
      window: { since: null, until: null, windowHours: null },
      filters: { rig: null, seat: null, codeMode: "unrecorded" },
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
          jevSelectorCalls: 0,
          jevSelectorTokens: { measured: 0, unmeasuredCalls: 0 },
        },
      ],
      byRigSeat: [],
    }).join("\n");
    expect(filteredUnrecorded).toContain("code_mode=unrecorded");
    expect(filteredUnrecorded).toContain("by code mode:");

    // N1: when ALL Jev calls are unmeasured, print "1 unmeasured" WITHOUT misleading "0 measured"
    const allUnmeasuredLines = formatEdgSummaryLines({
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
      window: { since: null, until: null, windowHours: null },
      filters: { rig: null, seat: null, codeMode: null },
      byCodeMode: [
        {
          codeMode: "code_mode",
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
        },
      ],
      byRigSeat: [
        {
          rigId: "openrig",
          ownerSession: "impl@openrig",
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
        },
      ],
    });
    const unmeasuredText = allUnmeasuredLines.join("\n");
    expect(unmeasuredText).toContain("jev_selector_calls=1 (tokens: 1 unmeasured)");
    expect(unmeasuredText).not.toContain("0 measured");
    expect(unmeasuredText).toContain("by code mode:");
    expect(unmeasuredText).toContain("code_mode=code_mode");
  });

  it("usage edg forwards --code-mode and refuses invalid --code-mode values locally (workspaces-q0ygw.8)", async () => {
    seen.length = 0;
    const res = await run(["edg", "--rig", "openrig", "--code-mode", "code_mode"], runningDeps(port));
    expect(res.exitCode).toBeUndefined();
    const firstUrl = must(seen[0], "first usage edg code-mode request").url;
    expect(firstUrl).toContain("/api/graphs/summary");
    expect(firstUrl).toContain("rig=openrig");
    expect(firstUrl).toContain("code_mode=code_mode");
    const out = res.logs.join("\n");
    expect(out).toContain("by code mode:");
    expect(out).toContain("code_mode=code_mode");
    expect(out).toContain("code_mode=unrecorded");

    seen.length = 0;
    const bad = await run(["edg", "--code-mode", "bogus"], runningDeps(port));
    expect(bad.exitCode).toBe(1);
    expect(bad.errors.join("\n")).toContain("invalid --code-mode");
    expect(seen.length).toBe(0);
  });

  it("usage edg end-to-end against real SqliteEdgGraphStore + graphRoutes returns exact SQLite-backed counts", async () => {
    const { createDb } = await import("../../daemon/src/db/connection.js");
    const { migrate } = await import("../../daemon/src/db/migrate.js");
    const { ALL_MIGRATIONS } = await import("../../daemon/src/db/all-migrations.js");
    const { SqliteEdgGraphStore } = await import("../../daemon/src/adapters/sqlite-edg-graph-store.js");
    const { graphRoutes } = await import("../../daemon/src/routes/graphs.js");
    const { parseInstant } = await import("../../daemon/src/domain/time-values.js");
    const { validateGraph } = await import("../../daemon/src/domain/edg/edg-validator.js");
    const { Hono } = await import("hono");

    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    const store = new SqliteEdgGraphStore(db);
    const app: InstanceType<typeof Hono> = new Hono();
    app.route("/api/graphs", graphRoutes(store, { clock: { now: () => parseInstant("2026-12-15T12:00:00.000Z") } }));

    const raw = { version: 1, graph_id: "e2e-g1", nodes: [{ id: "n", kind: "exec", argv: ["true"] }] };
    const checked = validateGraph(raw);
    if (!checked.ok) throw new Error("invalid fixture");
    await app.request("/api/graphs/record", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        graph: {
          graphId: "e2e-g1",
          graphHash: checked.spec.graphHash,
          scope: "workflow",
          rigId: "openrig",
          ownerSession: "daemon:edg",
          workflowInstanceId: null,
          rootQitemId: null,
          specJson: JSON.stringify(raw),
          status: "aborted_fallback",
          createdAt: "2026-12-15T11:30:00.000Z",
          updatedAt: "2026-12-15T11:40:00.000Z",
        },
        executions: [
          {
            executionId: "e2e-e1",
            graphId: "e2e-g1",
            nodeId: "n",
            attempt: 1,
            status: "failed",
            exitCode: 1,
            stdoutTail: "",
            stderrTail: "",
            spillPath: null,
            receiptHash: "a".repeat(64),
            startedAt: "2026-12-15T11:30:00.000Z",
            finishedAt: "2026-12-15T11:31:00.000Z",
          },
          {
            executionId: "e2e-e2",
            graphId: "e2e-g1",
            nodeId: "n",
            attempt: 2,
            status: "ok",
            exitCode: 0,
            stdoutTail: "",
            stderrTail: "",
            spillPath: null,
            receiptHash: "a".repeat(64),
            startedAt: "2026-12-15T11:40:00.000Z",
            finishedAt: "2026-12-15T11:40:01.000Z",
          },
        ],
        certificates: [
          {
            certId: "f".repeat(64),
            graphId: "e2e-g1",
            graphHash: checked.spec.graphHash,
            nodeId: "n",
            predReceiptHashesJson: "[]",
            exactArgsHash: "c".repeat(64),
            receiptHash: "a".repeat(64),
            bypassedBoundary: "daemon_workflow_step",
            selectorKind: "jev",
            selectorTokens: 250,
            createdAt: "2026-12-15T11:40:01.000Z",
          },
        ],
      }),
    });

    const liveServer = http.createServer((req, res) => {
      void (async () => {
        const response = await app.request(req.url ?? "/");
        res.statusCode = response.status;
        response.headers.forEach((v, k) => res.setHeader(k, v));
        res.end(await response.text());
      })();
    });
    await new Promise<void>((resolve) => liveServer.listen(0, "127.0.0.1", () => { resolve(); }));
    const livePort = (liveServer.address() as { port: number }).port;
    try {
      const jsonRun = await run(["edg", "--rig", "openrig", "--window", "1h", "--json"], runningDeps(livePort));
      expect(jsonRun.exitCode).toBeUndefined();
      expect(JSON.parse(jsonRun.logs.join("\n"))).toMatchObject({
        graphs: 1,
        executions: 2,
        certificates: 1,
        fallbackGraphs: 1,
        guardMissFallbacks: 0,
        fallbacksByCause: { unknown: 1 },
        resumes: 1,
        bypassesByBoundary: { daemon_workflow_step: 1 },
        jevSelectorCalls: 1,
        jevSelectorTokens: { measured: 250, unmeasuredCalls: 0 },
      });

      const humanRun = await run(["edg", "--rig", "openrig", "--window", "1h"], runningDeps(livePort));
      expect(humanRun.exitCode).toBeUndefined();
      const out = humanRun.logs.join("\n");
      expect(out).toContain("daemon_workflow_step=1");
      // workspaces-q082e: this snapshot carries no fallback cause (an older reporter), so it is unknown, never a guard miss.
      expect(out).toContain("fallbacks=1 (unknown=1)");
      expect(out).toContain("guard_miss_fallbacks=0");
      expect(out).toContain("resumes=1");
      expect(out).toContain("jev_selector_calls=1 (tokens: 250 measured)");

      // workspaces-q082e: --graphs lists each graph the summary counts, with its fallback cause, through GET /api/graphs.
      const listRun = await run(["edg", "--rig", "openrig", "--window", "1h", "--graphs"], runningDeps(livePort));
      expect(listRun.exitCode).toBeUndefined();
      expect(listRun.logs.join("\n")).toContain("e2e-g1  status=aborted_fallback  fallback_cause=unknown  seat=");
      const listJson = await run(["edg", "--rig", "openrig", "--window", "1h", "--graphs", "--json"], runningDeps(livePort));
      expect(JSON.parse(listJson.logs.join("\n"))).toMatchObject({ graphs: [{ graphId: "e2e-g1", status: "aborted_fallback", fallbackCause: "unknown", rigId: "openrig" }] });
    } finally {
      await new Promise<void>((resolve) => liveServer.close(() => { resolve(); }));
      db.close();
    }
  });

  it.each([false, true])("workspaces-q082e: usage edg --graphs preserves refusal guidance (json=%s)", async (json) => {
    failure = { status: 403, data: { error: "outside_tailnet", what_to_do: "Connect the violet observatory." } };
    const { logs, errors, exitCode } = await run(["edg", "--graphs", ...(json ? ["--json"] : [])], runningDeps(port));
    expect(exitCode).toBe(1);
    if (json) expect(JSON.parse(logs.join("\n"))).toMatchObject(failure.data);
    else expect(errors.join("\n")).toContain("Connect the violet observatory.");
  });

  describe.each(["top", "series", "cost", "edg"])("usage %s HTTP errors", (command) => {
    it.each([false, true])("preserves refusal guidance (json=%s)", async (json) => {
      failure = { status: 403, data: { error: "outside_tailnet", what_to_do: "Connect the violet observatory." } };
      const { logs, errors, exitCode } = await run([command, ...(json ? ["--json"] : [])], runningDeps(port));
      expect(exitCode).toBe(1);
      if (json) expect(JSON.parse(logs.join("\n"))).toMatchObject(failure.data);
      else expect(errors.join("\n")).toContain("Connect the violet observatory.");
    });
    it.each([400, 503])("keeps an HTTP %s response intact on stdout with --json", async (status) => {
      failure = { status, data: { code: "telemetry_read_unavailable", error: "Telemetry usage could not be read." } };
      const { logs, errors, exitCode } = await run([command, "--json"], runningDeps(port));

      expect(logs).toHaveLength(1);
      expect(JSON.parse(must(logs[0], "JSON stdout line"))).toEqual(failure.data);
      expect(errors).toEqual([]);
      expect(exitCode).toBe(status >= 500 ? 2 : 1);
    });

    it.each([400, 503])("keeps HTTP %s errors on stderr in human output", async (status) => {
      failure = { status, data: { error: "usage query failed" } };
      const { logs, errors, exitCode } = await run([command], runningDeps(port));

      expect(logs).toEqual([]);
      expect(errors).toEqual([failure.data["error"]]);
      expect(exitCode).toBe(status >= 500 ? 2 : 1);
    });
  });
});

describe("rig usage cost lines (OPR.0.7.0.2)", () => {
  it("labels a Claude estimate, its window and staleness; never prints a dollar figure for absent or Codex seats", async () => {
    const { costLine } = await import("../src/commands/usage.js");
    const reported = costLine({ seatSession: "dev@r", status: "reported", costUsd: 1.5, resets: 1, stale: true, ageSeconds: 900,
      window: { nativeSessionId: "s1", since: "2026-10-13T10:00:00.000Z", asOf: "2026-10-13T10:05:00.000Z" }, tokens: { input: 10, output: 2 } });
    expect(reported).toContain("$1.50 client-side estimate (Claude statusline) for session s1 since 2026-10-13T10:00:00.000Z");
    expect(reported).toContain("1 reset");
    expect(reported).toContain("STALE (900s old; kept as history)");
    const absent = costLine({ seatSession: "dev@r", status: "absent", reason: "Claude's statusline has reported no cost for this session", tokens: { input: 1, output: 1 } });
    expect(absent).toContain("cost: not reported");
    expect(absent).not.toContain("$");
    const codex = costLine({ seatSession: "cx@r", status: "no-cost-method", note: "no cost reported by the inspected method (Codex token_count events carry tokens only)", tokens: { input: 5000, output: 400 } });
    expect(codex).toContain("tokens in 5000 / out 400");
    expect(codex).not.toContain("$");
  });
});

describe("rig usage cost: a tiny estimate never reads as zero (OPR.0.7.0.2)", () => {
  it("prints <$0.01 below half a cent, rounds normally above, and keeps an exact reported zero", async () => {
    const { formatUsd, costLine } = await import("../src/commands/usage.js");
    expect(formatUsd(0.0004)).toBe("<$0.01");
    expect(formatUsd(0.0049)).toBe("<$0.01");
    expect(formatUsd(0.005)).toBe("$0.01");
    expect(formatUsd(1.234)).toBe("$1.23");
    expect(formatUsd(0)).toBe("$0.00");
    const line = costLine({ seatSession: "dev@r", status: "reported", costUsd: 0.0003, resets: 0, stale: false, ageSeconds: 5,
      window: { nativeSessionId: "s1", since: "2026-10-13T10:00:00.000Z", asOf: "2026-10-13T10:00:05.000Z" }, tokens: { input: 1, output: 1 } });
    expect(line).toContain("<$0.01 client-side estimate");
    expect(line).not.toContain("$0.00");
  });
});

describe("rig usage cost: Pi seats (OPR.0.7.0.2)", () => {
  it("does not invent a window when own entry times are unreadable", async () => {
    const { costLine } = await import("../src/commands/usage.js");
    const line = costLine({ seatSession: "devpi@r", runtime: "pi", status: "reported", costUsd: 1,
      window: { piSessionId: "s", since: null, asOf: null }, entries: { own: 1 }, tokens: { input: 1, output: 1 } });
    expect(line).toContain("for Pi session s");
    expect(line).not.toMatch(/since|last|null|undefined|garbage/);
  });
  it("names the model-priced estimate, its session and what isn't in it", async () => {
    const { costLine } = await import("../src/commands/usage.js");
    const line = costLine({ seatSession: "devpi@r", runtime: "pi", status: "reported", costUsd: 0.0675,
      window: { piSessionId: "fork-1", since: "2026-10-13T16:00:09.000Z", asOf: "2026-10-13T16:00:10.000Z" },
      entries: { own: 2, ownWithoutCost: 1, errorOrAborted: 2, inherited: { count: 5, costUsd: 0.0175 }, unknownOrigin: { count: 0, costUsd: null } },
      tokens: { input: 200, output: 40 } });
    expect(line).toContain("$0.07 model-priced estimate (Pi persisted entries, 2 own entries) for Pi session fork-1");
    expect(line).toContain("1 entry without a cost");
    expect(line).toContain("2 error/aborted turns included");
    expect(line).toContain("5 inherited from the fork, not counted ($0.02)");
    const absent = costLine({ seatSession: "devpi@r", runtime: "pi", status: "absent", reason: "Pi recorded no cost on this session's own entries",
      window: { piSessionId: "s" }, entries: { own: 1, ownWithoutCost: 1 }, tokens: { input: 1, output: 1 } });
    expect(absent).toContain("cost: not reported (Pi recorded no cost on this session's own entries)");
    expect(absent).not.toContain("$0.00");
  });
});



describe("rig usage cost: OpenRouter charge beside the Pi estimate (OPR.0.7.0.2 K4)", () => {
  const seat = (providerCharge: Record<string, unknown>) => ({ seatSession: "devpi@r", runtime: "pi", status: "reported", costUsd: 0.18,
    window: { piSessionId: "s1" }, entries: { own: 4 }, tokens: { input: 1, output: 1 }, providerCharge });
  it("names the provider charge, its coverage and account context, apart from the estimate", async () => {
    const { costLine } = await import("../src/commands/usage.js");
    const line = costLine(seat({ status: "partial", costUsd: 0.042, estimateForChargedUsd: 0.03,
      requests: { covered: 3, charged: 2, pending: 0, unavailable: { count: 1, reasons: { "not available after 5 lookups (last: HTTP 404)": 1 } }, notCovered: { count: 1 } },
      accountContext: { credentialSources: ["OPENROUTER_API_KEY (forwarded by OpenRig)"] } }));
    expect(line).toContain("$0.18 model-priced estimate");
    expect(line).toContain("OpenRouter charge $0.04 USD for 2 of 3 requests via OPENROUTER_API_KEY (forwarded by OpenRig), Pi estimate for them $0.03");
    expect(line).toContain("1 unavailable (not available after 5 lookups (last: HTTP 404)), 1 not covered (provider-reported, not added to the estimate)");
  });
  it("says unavailable or not looked up, never a $0 charge", async () => {
    const { costLine } = await import("../src/commands/usage.js");
    const unavailable = costLine(seat({ status: "unavailable", requests: { covered: 1, unavailable: { count: 1, reasons: { "HTTP 401": 1 } }, notCovered: { count: 0 } } }));
    expect(unavailable).toContain("OpenRouter charge unavailable (HTTP 401)");
    expect(unavailable).not.toContain("$0.00");
    expect(costLine(seat({ status: "none", requests: { covered: 2, notCovered: { count: 0 } } }))).toContain("OpenRouter charge not looked up");
    expect(costLine(seat({ status: "not-applicable", requests: { covered: 0, notCovered: { count: 0 } } }))).not.toContain("OpenRouter");
  });
});
