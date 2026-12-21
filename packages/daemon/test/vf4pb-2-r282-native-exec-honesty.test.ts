/**
 * workspaces-vf4pb.2, review-282 fixes:
 * F1: native Codex nested/batched counts count only real tools.*( calls: text in strings, template text and comments is not a call,
 *     and an unlexable cell counts once with nested calls unknown.
 * F2: a truncated, unreadable, missing or unread Codex rollout is never presented as a complete zero: rig health says coverage is
 *     incomplete instead of "0 real Code Mode calls", and code_mode_share reads unknown, not 0.
 * F3 (found by owner): native cells are stamped with the rig NAME of their member@rig seat, like graph records, so they verify
 *     that seat's graphs.
 */
import fs from "node:fs";
import vm from "node:vm";
import os from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { summarizeEdgGraphs, validateGraph } from "../src/domain/edg/ports.js";
import { InMemoryEdgGraphStore } from "../src/domain/edg/in-memory-edg-graph-store.js";
import {
  InMemoryCodeModeExecStore,
  parseCodexRolloutExecCells,
  rolloutCoversWindow,
  type CodexNativeExecReader,
  type CodexRolloutCoverage,
  type NativeCodexExecCell,
} from "../src/domain/code-mode-exec/ports.js";
import { CodeModeVacuityHealthSource, evaluateCodeModeVacuity } from "../src/domain/code-mode-vacuity-health.js";
import { SqliteUsageSamples } from "../src/adapters/sqlite-usage-samples.js";
import { CodexRolloutExecCellsReader, codexRolloutTargetsOf } from "../src/adapters/codex-rollout-exec-cells.js";
import { TypeScriptCodexExecScriptAnalyzer } from "../src/adapters/typescript-codex-exec-script-analyzer.js";
import { SqliteEdgGraphStore } from "../src/adapters/sqlite-edg-graph-store.js";
import { SqliteCodeModeExecStore, resolveSessionRuntimeForEdg } from "../src/adapters/sqlite-code-mode-exec-store.js";
import { graphRoutes } from "../src/routes/graphs.js";
import { parseInstant, timeTextOf } from "../src/domain/time-values.js";

const SEAT = { rigId: "openrig", ownerSession: "build-impl2@openrig" };
const ANALYZER = new TypeScriptCodexExecScriptAnalyzer();

function execLine(callId: string, input: string, timestamp = "2026-11-03T12:00:00.000Z"): string {
  return JSON.stringify({ timestamp, type: "response_item", payload: { type: "custom_tool_call", call_id: callId, name: "exec", input } });
}

function countsOf(input: string): [number | null, boolean | null] {
  const cells = parseCodexRolloutExecCells([execLine("c", input)], SEAT, ANALYZER);
  const cell = cells[0];
  if (!cell) throw new Error("no exec cell parsed");
  return [cell.nestedCalls, cell.batched];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A reader fake that answers through both the old and the new port, so the same fixture runs against either revision. */
function fakeReader(cells: readonly NativeCodexExecCell[], coverage: readonly CodexRolloutCoverage[]): CodexNativeExecReader & { listNativeExecCells: () => readonly NativeCodexExecCell[] } {
  return { readNativeExec: () => ({ cells, coverage, enumeration: "complete" }), listNativeExecCells: () => cells };
}

describe("review-282 F1: native Codex nested calls count only real calls", () => {
  it("text in a string literal, template text, a line or block comment, or a regex literal is not a tools.* call", () => {
    expect(countsOf('text("tools.fake() tools.other()")')).toEqual([0, false]);
    expect(countsOf("// tools.a()\nawait tools.b();")).toEqual([1, false]);
    expect(countsOf("/* tools.a(); tools.b(); */ await tools.c();")).toEqual([1, false]);
    expect(countsOf("const x = 1 /* tools.a(); */; await tools.b();")).toEqual([1, false]);
    expect(countsOf("/* tools.a()\n   tools.b() */\nawait tools.c();")).toEqual([1, false]);
    expect(countsOf("'tools.a()'; await tools.b();")).toEqual([1, false]);
    expect(countsOf("const s = `tools.a() ${await tools.b()} tools.c()`;")).toEqual([1, false]);
    expect(countsOf("/tools\\.a\\(/.test(x); await tools.b();")).toEqual([1, false]);
    expect(countsOf('log("Promise.all("); await tools.a();')).toEqual([1, false]);
  });

  it("real calls still count: two awaited calls, Promise.all, a call inside a template expression, and around divisions", () => {
    expect(countsOf("await tools.a(); await tools.b()")).toEqual([2, true]);
    expect(countsOf("await Promise.all([tools.a(), tools.b()])")).toEqual([2, true]);
    expect(countsOf("await Promise.allSettled([tools.a()])")).toEqual([1, true]);
    expect(countsOf("const t = `${`${await tools.a()}`}`;")).toEqual([1, false]);
    expect(countsOf("const r = a / b; await tools.x(); const s = c / d;")).toEqual([1, false]);
    expect(countsOf("return /x/.test(await tools.y());")).toEqual([1, false]);
    expect(countsOf("const ok = (() => { return /tools.read(\\d+)/.test(log); })(); await tools.b();")).toEqual([1, false]);
  });

  it("a cell whose code cannot be lexed counts once with its nested calls unknown, never a guess", () => {
    expect(countsOf('await tools.a(); "unterminated')).toEqual([null, null]);
    expect(countsOf("await tools.a(); /* open comment")).toEqual([null, null]);
    expect(countsOf("await tools.a(); }")).toEqual([null, null]);
    const cells = parseCodexRolloutExecCells([
      execLine("lexed-batched", "await tools.a(); await tools.b()"),
      execLine("lexed-single", "await tools.a()"),
      execLine("unlexable", 'await tools.a(); await tools.b(); "oops'),
    ], SEAT, ANALYZER);
    const report = summarizeEdgGraphs(new InMemoryEdgGraphStore(), { rig: null, seat: null, sinceIso: null, untilIso: null, windowHours: null }, [], cells);
    expect(report.codexNativeExec).toEqual({ cells: 3, batchedCells: 1, singleCells: 1, nestedUnknownCells: 1, nestedCalls: 3 });
  });
});

describe("review-282 F2: a partial rollout read is never a complete zero", () => {
  it("the reader says per seat whether it read the whole rollout, a bounded tail, nothing (missing) or failed (unreadable)", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "r282-coverage-"));
    try {
      const rollout = path.join(tmpDir, "rollout.jsonl");
      const first = execLine("early", "await tools.a()", "2026-11-03T10:00:00.000Z");
      const second = execLine("late", "await tools.b()", "2026-11-03T11:00:00.000Z");
      fs.writeFileSync(rollout, `${first}\n${second}\n`, "utf8");
      fs.symlinkSync(rollout, path.join(tmpDir, "link.jsonl"));
      fs.writeFileSync(path.join(tmpDir, "auth.json"), "{}", "utf8");
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), "r282-outside-"));
      fs.writeFileSync(path.join(outside, "rollout.jsonl"), `${first}\n`, "utf8");
      try {
        const target = (seat: string, rolloutPath: string | null) => ({ rigId: "openrig", ownerSession: seat, rolloutPath, allowedRoots: [tmpDir] });
        const whole = new CodexRolloutExecCellsReader({
          targets: () => [
            target("complete@openrig", rollout),
            target("missing@openrig", path.join(tmpDir, "nope.jsonl")),
            target("no-path@openrig", null),
            target("symlink@openrig", path.join(tmpDir, "link.jsonl")),
            target("not-jsonl@openrig", path.join(tmpDir, "auth.json")),
            target("outside@openrig", path.join(outside, "rollout.jsonl")),
          ],
        }).readNativeExec();
        expect(whole.coverage.map((c) => [c.ownerSession, c.status, c.coveredSince])).toEqual([
          ["complete@openrig", "complete", "2026-11-03T10:00:00.000Z"],
          ["missing@openrig", "missing", null],
          ["no-path@openrig", "missing", null],
          ["symlink@openrig", "unreadable", null],
          ["not-jsonl@openrig", "unreadable", null],
          ["outside@openrig", "unreadable", null],
        ]);
        expect(whole.cells.map((c) => c.callId)).toEqual(["early", "late"]);

        const tail = new CodexRolloutExecCellsReader({
          targets: () => [target("truncated@openrig", rollout)],
          maxBytes: Buffer.byteLength(`${second}\n`, "utf8") + 10,
        }).readNativeExec();
        expect(tail.coverage.map((c) => [c.status, c.coveredSince])).toEqual([["truncated", "2026-11-03T11:00:00.000Z"]]);
        expect(tail.cells.map((c) => c.callId)).toEqual(["late"]);
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("a rollout over the 16 MiB cap with its only exec cell at the start reads as truncated, not as complete with zero cells", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "r282-big-"));
    try {
      const rollout = path.join(tmpDir, "rollout.jsonl");
      const padding = JSON.stringify({ timestamp: "2026-11-03T12:00:01.000Z", type: "event_msg", payload: { text: "x".repeat(4000) } });
      const lines = [execLine("only-call", "await tools.a()")];
      while (lines.length * padding.length < 17_500_000) lines.push(padding);
      fs.writeFileSync(rollout, `${lines.join("\n")}\n`, "utf8");
      const read = new CodexRolloutExecCellsReader({
        targets: () => [{ rigId: "openrig", ownerSession: "big@openrig", rolloutPath: rollout, allowedRoots: [tmpDir] }],
      }).readNativeExec();
      expect(read.cells).toEqual([]);
      expect(read.coverage.map((c) => [c.status, c.coveredSince])).toEqual([["truncated", "2026-11-03T12:00:01.000Z"]]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("a read covers a window only when complete, or truncated with its earliest record at or before the window start", () => {
    const since = "2026-11-03T10:00:00.000Z";
    expect(rolloutCoversWindow({ status: "complete", coveredSince: timeTextOf("2026-11-03T11:00:00.000Z") }, since)).toBe(true);
    expect(rolloutCoversWindow({ status: "truncated", coveredSince: timeTextOf("2026-11-03T10:00:00.000Z") }, since)).toBe(true);
    expect(rolloutCoversWindow({ status: "truncated", coveredSince: timeTextOf("2026-11-03T10:00:00.001Z") }, since)).toBe(false);
    expect(rolloutCoversWindow({ status: "truncated", coveredSince: timeTextOf("2026-11-03T09:00:00.000Z") }, null)).toBe(false);
    expect(rolloutCoversWindow({ status: "truncated", coveredSince: null }, since)).toBe(false);
    expect(rolloutCoversWindow({ status: "unreadable", coveredSince: null }, since)).toBe(false);
    expect(rolloutCoversWindow({ status: "missing", coveredSince: null }, since)).toBe(false);
  });

  it("rig health claims 0 real Code Mode calls only for seats whose calls were fully read; the rest say coverage is incomplete", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const nowIso = "2026-11-03T16:00:00.000Z";
      const seats = ["complete", "early-tail", "late-tail", "missing", "unreadable", "unread"].map((s) => `${s}@openrig`);
      for (const seat of seats) {
        db.prepare("INSERT INTO usage_samples (seat_session, node_id, lane, total_input_tokens, total_output_tokens, used_percentage, captured_at) VALUES (?, 'n', 'context', 1000, 0, 5, '2026-11-03T14:00:00.000Z')").run(seat);
        db.prepare("INSERT INTO usage_samples (seat_session, node_id, lane, total_input_tokens, total_output_tokens, used_percentage, captured_at) VALUES (?, 'n', 'context', 6000, 0, 9, '2026-11-03T15:30:00.000Z')").run(seat);
      }
      const coverage: CodexRolloutCoverage[] = [
        { rigId: "openrig", ownerSession: "complete@openrig", status: "complete", coveredSince: timeTextOf("2026-11-03T15:00:00.000Z") },
        { rigId: "openrig", ownerSession: "early-tail@openrig", status: "truncated", coveredSince: timeTextOf("2026-11-03T09:00:00.000Z") },
        { rigId: "openrig", ownerSession: "late-tail@openrig", status: "truncated", coveredSince: timeTextOf("2026-11-03T15:00:00.000Z") },
        { rigId: "openrig", ownerSession: "missing@openrig", status: "missing", coveredSince: null },
        { rigId: "openrig", ownerSession: "unreadable@openrig", status: "unreadable", coveredSince: null },
      ];
      const seatRows = seats.map((sessionName) => ({ sessionName, runtime: "codex", sessionStatus: "running", sessionCodeMode: true }));
      const entries = evaluateCodeModeVacuity({
        seats: seatRows,
        usageSamples: new SqliteUsageSamples(db),
        codeExecStore: new InMemoryCodeModeExecStore(),
        codexNativeExec: { cells: [], coverage, enumeration: "complete" },
        nowIso,
        windowHours: 6,
      });
      expect(entries.map((e) => [e.sessionName, e.evidence, e.rolloutCoverage])).toEqual([
        ["complete@openrig", "zero_calls", "complete"],
        ["early-tail@openrig", "zero_calls", "truncated"],
        ["late-tail@openrig", "coverage_incomplete", "truncated"],
        ["missing@openrig", "coverage_incomplete", "missing"],
        ["unread@openrig", "coverage_incomplete", "unknown"],
        ["unreadable@openrig", "coverage_incomplete", "unreadable"],
      ]);

      const source = new CodeModeVacuityHealthSource({
        seats: () => seatRows,
        usageSamples: () => new SqliteUsageSamples(db),
        codeExecStore: new InMemoryCodeModeExecStore(),
        codexNativeExecReader: fakeReader([], coverage),
        clock: { now: () => parseInstant(nowIso) },
      });
      const notices = source.coverage();
      expect(notices).toHaveLength(1);
      const notice = notices[0];
      const reason = notice !== undefined && "reason" in notice ? notice.reason : "";
      const [zeroPart = "", incompletePart = ""] = reason.split("coverage incomplete");
      expect(zeroPart).toContain("2 running Code Mode seat(s) burned tokens over the last 6h with 0 real Code Mode calls");
      expect(zeroPart).toContain("complete@openrig (codex");
      expect(zeroPart).toContain("early-tail@openrig (codex");
      for (const seat of ["late-tail@openrig", "missing@openrig", "unreadable@openrig", "unread@openrig"]) {
        expect(zeroPart).not.toContain(seat);
        expect(incompletePart).toContain(seat);
      }
      expect(incompletePart).toContain("so 0 calls is not claimed");
      expect(incompletePart).toContain("late-tail@openrig (codex, rollout truncated");
    } finally {
      db.close();
    }
  });

  it("code_mode_share reads unknown, not 0, when a Code Mode graph's Codex seat has no call found and a rollout read that misses the window", async () => {
    const summaryFor = async (coverage: CodexRolloutCoverage[]): Promise<Record<string, unknown>> => {
      const db = createFullTestDb();
      try {
        const app = new Hono();
        app.route("/api/graphs", graphRoutes(new SqliteEdgGraphStore(db), {
          clock: { now: () => parseInstant("2026-11-03T16:00:00.000Z") },
          codeExecStore: new SqliteCodeModeExecStore(db),
          codexNativeExecReader: fakeReader([], coverage),
          resolveSessionRuntime: () => "codex",
        }));
        const nodes = [{ id: "s1", kind: "exec" as const, argv: ["echo", "1"] }];
        const raw = { version: 1, graph_id: "g-codex", nodes };
        const checked = validateGraph(raw);
        if (!checked.ok) throw new Error("bad fixture graph");
        const rec = await app.request("/api/graphs/record", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            graph: { graphId: "g-codex", graphHash: checked.spec.graphHash, scope: "in_seat", rigId: null, ownerSession: "build-impl2@openrig",
              workflowInstanceId: null, rootQitemId: null, specJson: JSON.stringify(raw), status: "completed", codeMode: true,
              createdAt: "2026-11-03T15:00:00.000Z", updatedAt: "2026-11-03T15:00:00.000Z" },
            executions: [],
            certificates: [],
          }),
        });
        expect(rec.status).toBe(200);
        const res = await app.request("/api/graphs/summary?window_hours=6");
        expect(res.status).toBe(200);
        const body: unknown = await res.json();
        if (!isRecord(body)) throw new Error("summary is not an object");
        return body;
      } finally {
        db.close();
      }
    };
    const seatCoverage = (status: CodexRolloutCoverage["status"], coveredSince: string | null): CodexRolloutCoverage[] => [
      { rigId: "openrig", ownerSession: "build-impl2@openrig", status, coveredSince: coveredSince === null ? null : timeTextOf(coveredSince) },
    ];

    const truncated = await summaryFor(seatCoverage("truncated", "2026-11-03T14:00:00.000Z"));
    expect(truncated["codeModeShare"]).toBeNull();
    expect(truncated["codeModeShareCoverage"]).toEqual({ status: "partial", verifiedGraphs: 0, unverifiableGraphs: 1 });
    const truncatedBuckets: unknown[] = Array.isArray(truncated["byRigSeat"]) ? truncated["byRigSeat"] : [];
    const bucket = truncatedBuckets[0];
    expect(isRecord(bucket) ? bucket["codexRolloutCoverage"] : undefined).toEqual({ status: "truncated", windowCovered: false });

    for (const status of ["missing", "unreadable"] as const) {
      const partial = await summaryFor(seatCoverage(status, null));
      expect(partial["codeModeShare"]).toBeNull();
      expect(partial["codeModeShareCoverage"]).toEqual({ status: "partial", verifiedGraphs: 0, unverifiableGraphs: 1 });
    }

    const earlyTail = await summaryFor(seatCoverage("truncated", "2026-11-03T09:00:00.000Z"));
    expect(earlyTail["codeModeShare"]).toBe(0);
    expect(earlyTail["codeModeShareCoverage"]).toEqual({ status: "complete", verifiedGraphs: 0, unverifiableGraphs: 0 });

    const complete = await summaryFor(seatCoverage("complete", "2026-11-03T14:00:00.000Z"));
    expect(complete["codeModeShare"]).toBe(0);
    expect(complete["codeModeShareCoverage"]).toEqual({ status: "complete", verifiedGraphs: 0, unverifiableGraphs: 0 });
  });
});

describe("review-282 F3: native cells carry the rig name of their seat, like graph records", () => {
  it("a live Codex seat of a rig whose id differs from its name gets a target stamped with the rig name", () => {
    const targets = codexRolloutTargetsOf(
      [
        { rigId: "01RIGTABLEKEY000000000000", runtime: "codex", canonicalSessionName: "build-impl2@openrig" },
        { rigId: "01RIGTABLEKEY000000000000", runtime: "pi", canonicalSessionName: "build-pi@openrig" },
        { rigId: "01RIGTABLEKEY000000000000", runtime: "codex", canonicalSessionName: null },
      ],
      { rolloutPathOf: (seat) => `/homes/${seat}/rollout.jsonl`, allowedRootsOf: (seat) => [`/homes/${seat}`] },
    );
    expect(targets).toEqual([
      { rigId: "openrig", ownerSession: "build-impl2@openrig", rolloutPath: "/homes/build-impl2@openrig/rollout.jsonl", allowedRoots: ["/homes/build-impl2@openrig"] },
    ]);
  });

  it("a real exec cell read through those targets verifies that seat's Code Mode graph in one rig/seat bucket", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "r282-f3-"));
    const db = createFullTestDb();
    try {
      const rollout = path.join(tmpDir, "rollout.jsonl");
      fs.writeFileSync(rollout, `${execLine("real-call", "await tools.a()", "2026-11-03T15:30:00.000Z")}\n`, "utf8");
      const reader = new CodexRolloutExecCellsReader({
        targets: () => codexRolloutTargetsOf(
          [{ rigId: "01RIGTABLEKEY000000000000", runtime: "codex", canonicalSessionName: "build-impl2@openrig" }],
          { rolloutPathOf: () => rollout, allowedRootsOf: () => [tmpDir] },
        ),
      });
      const app = new Hono();
      app.route("/api/graphs", graphRoutes(new SqliteEdgGraphStore(db), {
        clock: { now: () => parseInstant("2026-11-03T16:00:00.000Z") },
        codeExecStore: new SqliteCodeModeExecStore(db),
        codexNativeExecReader: reader,
      }));
      const raw = { version: 1, graph_id: "g-f3", nodes: [{ id: "s1", kind: "exec" as const, argv: ["echo", "1"] }] };
      const checked = validateGraph(raw);
      if (!checked.ok) throw new Error("bad fixture graph");
      const rec = await app.request("/api/graphs/record", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          graph: { graphId: "g-f3", graphHash: checked.spec.graphHash, scope: "in_seat", rigId: null, ownerSession: "build-impl2@openrig",
            workflowInstanceId: null, rootQitemId: null, specJson: JSON.stringify(raw), status: "completed", codeMode: true,
            createdAt: "2026-11-03T15:00:00.000Z", updatedAt: "2026-11-03T15:00:00.000Z" },
          executions: [],
          certificates: [],
        }),
      });
      expect(rec.status).toBe(200);
      const res = await app.request("/api/graphs/summary?window_hours=6&rig=openrig");
      const body: unknown = await res.json();
      if (!isRecord(body)) throw new Error("summary is not an object");
      expect(body["codeModeShare"]).toBe(1);
      const buckets: unknown[] = Array.isArray(body["byRigSeat"]) ? body["byRigSeat"] : [];
      expect(buckets.map((b) => (isRecord(b) ? [b["rigId"], b["ownerSession"], b["graphs"], isRecord(b["codexNativeExec"]) ? b["codexNativeExec"]["cells"] : null] : null))).toEqual([
        ["openrig", "build-impl2@openrig", 1, 1],
      ]);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("review-282c F1 (Jim: a real JS parser): every cell gets the real call count; only a cell that does not parse is unknown", () => {
  it("the reviewer's obj.return / tools.a() / 2 counts 1, and so does obj.case", () => {
    expect(countsOf("const obj = { return: 12 }; const x = obj.return / tools.a() / 2;")).toEqual([1, false]);
    expect(countsOf("const obj = { case: 12 }; const x = obj.case / tools.a() / 2;")).toEqual([1, false]);
  });

  it("a regex literal after if (...), a loop condition, a block or a contextual word is a regex: its text is not a call", () => {
    expect(countsOf("if (true) /tools.fake() tools.other()/.test('anything');")).toEqual([0, false]);
    expect(countsOf("while (false) /tools.a()/.test(s); await tools.b();")).toEqual([1, false]);
    expect(countsOf("{ } /tools.a()/.test(s);")).toEqual([0, false]);
    expect(countsOf("for (const m of /tools.a()/g.exec(s) ?? []) { log(m); }")).toEqual([0, false]);
    expect(countsOf("for (const m of /tools.x(a|b)c/g.exec(s) ?? []) log(m);")).toEqual([0, false]);
  });

  it("division after ), }, ++ or a name keeps every real call in the count", () => {
    expect(countsOf("const r = (a + b) / 2; const q = f(a) / 3;")).toEqual([0, false]);
    expect(countsOf("const n = (await tools.a()).length / 2;")).toEqual([1, false]);
    expect(countsOf("const m = (await tools.a()) / 2;")).toEqual([1, false]);
    expect(countsOf("let k = 1; const z = k++ / 2 / 1; await tools.b();")).toEqual([1, false]);
    expect(countsOf("const y = arr[0] / 2; await tools.b(); const w = 4 / 2;")).toEqual([1, false]);
    expect(countsOf("const p = { v: 8 }; const h = (() => p)().v / tools.a();")).toEqual([1, false]);
  });

  it("review-282d N1: Promise[\"all\"] and Promise[\"allSettled\"] batch like the dot form", () => {
    expect(countsOf('await Promise["all"]([tools.a()]);')).toEqual([1, true]);
    expect(countsOf('await Promise["allSettled"]([tools.a()]);')).toEqual([1, true]);
    expect(countsOf('await Promise["resolve"](tools.a());')).toEqual([1, false]);
  });

  it("every fixture's count equals the tools calls the cell really makes when run in Node", async () => {
    const fixtures = [
      'text("tools.fake() tools.other()")',
      "// tools.a()\nawait tools.b();",
      "/* tools.a(); tools.b(); */ await tools.c();",
      "const x = 1 /* tools.a(); */; await tools.b();",
      "/* tools.a()\n   tools.b() */\nawait tools.c();",
      "'tools.a()'; await tools.b();",
      "const t = `tools.a() ${await tools.b()} tools.c()`;",
      "/tools\\.a\\(/.test(s); await tools.b();",
      "await tools.a(); await tools.b()",
      "await Promise.all([tools.a(), tools.b()])",
      "await Promise.allSettled([tools.a()])",
      "const u = `${`${await tools.a()}`}`;",
      "const r = a / b; await tools.x(); const q = c / d;",
      "return /x/.test(await tools.y());",
      "const ok = (() => { return /tools.read(\\d+)/.test(s); })(); await tools.b();",
      "if (true) /tools.fake() tools.other()/.test('anything');",
      "while (false) /tools.a()/.test(s); await tools.b();",
      "{ } /tools.a()/.test(s);",
      "for (const m of /tools.a()/g.exec(s) ?? []) { log(m); }",
      "for (const m of /tools.x(a|b)c/g.exec(s) ?? []) log(m);",
      "const r = (a + b) / 2; const q = f(a) / 3;",
      "const n = (await tools.a()).length / 2;",
      "const m = (await tools.a()) / 2;",
      "let k = 1; const z = k++ / 2 / 1; await tools.b();",
      "const y = arr[0] / 2; await tools.b(); const w = 4 / 2;",
      "const obj = { return: 12 }; const x = obj.return / tools.a() / 2;",
      "const obj = { case: 12 }; const x = obj.case / tools.a() / 2;",
      "const p = { v: 8 }; const h = (() => p)().v / tools.a();",
      'await tools["read_file"]({ path: "a" });',
      'await Promise["all"]([tools.a()]);',
      'await Promise["allSettled"]([tools.a()]);',
      'await Promise["resolve"](tools.a());',
    ];
    for (const body of fixtures) {
      let calls = 0;
      const tools = new Proxy({}, { get: () => () => { calls += 1; return Promise.resolve({ length: 4 }); } });
      const sandbox = { tools, text: (v: string) => v, log: () => undefined, s: "anything", a: 1, b: 2, c: 3, d: 4, f: (v: number) => v, arr: [8] };
      const run: unknown = new vm.Script(`(async () => { ${body} })()`).runInNewContext(sandbox);
      await run;
      const [nested] = countsOf(body);
      expect([body, nested]).toEqual([body, calls]);
    }
  });

  it("a cell that does not parse counts once with its nested calls unknown", () => {
    expect(countsOf('await tools.a(); "unterminated')).toEqual([null, null]);
    expect(countsOf("await tools.a(); /* open comment")).toEqual([null, null]);
    expect(countsOf("await tools.a(); }")).toEqual([null, null]);
    expect(countsOf("await tools.a(); const = 1;")).toEqual([null, null]);
    // The cell is JavaScript: TypeScript-only syntax does not parse.
    expect(countsOf("let x: number = 1; await tools.a();")).toEqual([null, null]);
  });
});

describe("review-282b F2: no rollout evidence for a Code Mode graph's owner is unknown, never a complete zero", () => {
  async function summaryWith(opts: {
    readonly owner: string;
    readonly runtimeOf?: (owner: string) => string | null;
    readonly reader?: CodexNativeExecReader;
    readonly noStore?: boolean;
  }): Promise<Record<string, unknown>> {
    const db = createFullTestDb();
    try {
      const app = new Hono();
      app.route("/api/graphs", graphRoutes(new SqliteEdgGraphStore(db), {
        clock: { now: () => parseInstant("2026-11-03T16:00:00.000Z") },
        ...(opts.noStore === true ? {} : { codeExecStore: new SqliteCodeModeExecStore(db) }),
        ...(opts.reader !== undefined ? { codexNativeExecReader: opts.reader } : {}),
        ...(opts.runtimeOf !== undefined ? { resolveSessionRuntime: opts.runtimeOf } : {}),
      }));
      const raw = { version: 1, graph_id: "g-owner", nodes: [{ id: "s1", kind: "exec" as const, argv: ["echo", "1"] }] };
      const checked = validateGraph(raw);
      if (!checked.ok) throw new Error("bad fixture graph");
      const rec = await app.request("/api/graphs/record", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          graph: { graphId: "g-owner", graphHash: checked.spec.graphHash, scope: "in_seat", rigId: null, ownerSession: opts.owner,
            workflowInstanceId: null, rootQitemId: null, specJson: JSON.stringify(raw), status: "completed", codeMode: true,
            createdAt: "2026-11-03T15:00:00.000Z", updatedAt: "2026-11-03T15:00:00.000Z" },
          executions: [],
          certificates: [],
        }),
      });
      expect(rec.status).toBe(200);
      const res = await app.request("/api/graphs/summary?window_hours=6");
      const body: unknown = await res.json();
      if (!isRecord(body)) throw new Error("summary is not an object");
      return body;
    } finally {
      db.close();
    }
  }
  const partial = { status: "partial", verifiedGraphs: 0, unverifiableGraphs: 1 };

  it("a Codex owner with no coverage row (a seat that is not live, or no rollout target) reads unknown", async () => {
    const body = await summaryWith({ owner: "codex@probe", runtimeOf: () => "codex", reader: fakeReader([], []) });
    expect(body["codeModeShare"]).toBeNull();
    expect(body["codeModeShareCoverage"]).toEqual(partial);
  });

  it("an owner whose runtime is not on record (the reviewer's private-daemon case) reads unknown", async () => {
    const body = await summaryWith({ owner: "codex@probe", reader: fakeReader([], []) });
    expect(body["codeModeShare"]).toBeNull();
    expect(body["codeModeShareCoverage"]).toEqual(partial);
  });

  it("a Codex owner with no native reader at all reads unknown", async () => {
    const body = await summaryWith({ owner: "codex@probe", runtimeOf: () => "codex" });
    expect(body["codeModeShare"]).toBeNull();
    expect(body["codeModeShareCoverage"]).toEqual(partial);
  });

  it("a pi owner whose calls are all stored keeps an honest 0; a covered Codex owner keeps an honest 0", async () => {
    const pi = await summaryWith({ owner: "build-pi@openrig", runtimeOf: () => "pi", reader: fakeReader([], []) });
    expect(pi["codeModeShare"]).toBe(0);
    expect(pi["codeModeShareCoverage"]).toEqual({ status: "complete", verifiedGraphs: 0, unverifiableGraphs: 0 });
    const covered = await summaryWith({
      owner: "codex@probe",
      runtimeOf: () => "codex",
      reader: fakeReader([], [{ rigId: "probe", ownerSession: "codex@probe", status: "complete", coveredSince: timeTextOf("2026-11-03T09:00:00.000Z") }]),
    });
    expect(covered["codeModeShare"]).toBe(0);
    expect(covered["codeModeShareCoverage"]).toEqual({ status: "complete", verifiedGraphs: 0, unverifiableGraphs: 0 });
  });

  it("a pi owner with no invocation store read, and a covered Codex owner whose target list was unreadable, both read unknown", async () => {
    const noStore = await summaryWith({ owner: "build-pi@openrig", runtimeOf: () => "pi", reader: fakeReader([], []), noStore: true });
    expect(noStore["codeModeShare"]).toBeNull();
    expect(noStore["codeModeShareCoverage"]).toEqual(partial);
    const unreadableList = await summaryWith({
      owner: "codex@probe",
      runtimeOf: () => "codex",
      reader: { readNativeExec: () => ({ cells: [], coverage: [{ rigId: "probe", ownerSession: "codex@probe", status: "complete", coveredSince: timeTextOf("2026-11-03T09:00:00.000Z") }], enumeration: "unreadable" }) },
    });
    expect(unreadableList["codeModeShare"]).toBeNull();
    expect(unreadableList["codeModeShareCoverage"]).toEqual(partial);
  });

  it("the seat records give a graph owner's runtime, and an owner with no record gives none", () => {
    const db = createFullTestDb();
    try {
      db.prepare("INSERT OR IGNORE INTO rigs (id, name, created_at, updated_at) VALUES ('01RIGKEY', 'probe', '2026-11-03T10:00:00.000Z', '2026-11-03T10:00:00.000Z')").run();
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd, code_mode, created_at) VALUES ('n-codex', '01RIGKEY', 'codex', 'codex', '/tmp', 1, '2026-11-03T10:00:00.000Z')").run();
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status, code_mode) VALUES ('s-codex', 'n-codex', 'codex@probe', 'stopped', 1)").run();
      expect(resolveSessionRuntimeForEdg(db, "codex@probe")).toBe("codex");
      expect(resolveSessionRuntimeForEdg(db, "nobody@probe")).toBeNull();
    } finally {
      db.close();
    }
  });

  it("a failed rollout target enumeration reports the whole read as unreadable, not an empty complete read", () => {
    const read = new CodexRolloutExecCellsReader({ targets: () => { throw new Error("inventory unavailable"); } }).readNativeExec();
    expect(read).toEqual({ cells: [], coverage: [], enumeration: "unreadable" });
  });
});

describe("review-282b census (a)+(b): counts nobody could read are unknown, never 0", () => {
  async function summaryOf(opts: { readonly store: boolean; readonly reader?: CodexNativeExecReader }): Promise<Record<string, unknown>> {
    const db = createFullTestDb();
    try {
      const app = new Hono();
      app.route("/api/graphs", graphRoutes(new SqliteEdgGraphStore(db), {
        clock: { now: () => parseInstant("2026-11-03T16:00:00.000Z") },
        ...(opts.store ? { codeExecStore: new SqliteCodeModeExecStore(db) } : {}),
        ...(opts.reader !== undefined ? { codexNativeExecReader: opts.reader } : {}),
        resolveSessionRuntime: () => "codex",
      }));
      const res = await app.request("/api/graphs/summary?window_hours=6");
      const body: unknown = await res.json();
      if (!isRecord(body)) throw new Error("summary is not an object");
      return body;
    } finally {
      db.close();
    }
  }

  it("with no invocation store, openrig_code_exec counts are null and the summary says the store is unavailable", async () => {
    const body = await summaryOf({ store: false, reader: fakeReader([], []) });
    expect(body["codeExec"]).toBeNull();
    expect(body["codeExecAvailability"]).toBe("unavailable");
    expect(body["codexNativeExecAvailability"]).toBe("complete");
  });

  it("with no native reader, or a target list that could not be read, native Codex counts are null with the reason", async () => {
    const noReader = await summaryOf({ store: true });
    expect(noReader["codexNativeExec"]).toBeNull();
    expect(noReader["codexNativeExecAvailability"]).toBe("unavailable");
    expect(noReader["codeExecAvailability"]).toBe("complete");
    expect(noReader["codeExec"]).toEqual({ calls: 0, errors: 0, bridgeCalls: 0 });
    const unreadable = await summaryOf({ store: true, reader: { readNativeExec: () => ({ cells: [], coverage: [], enumeration: "unreadable" }) } });
    expect(unreadable["codexNativeExec"]).toBeNull();
    expect(unreadable["codexNativeExecAvailability"]).toBe("unreadable");
  });
});
