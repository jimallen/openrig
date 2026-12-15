// workspaces-q0ygw.1.2 (EDG U2): the runner's use cases on in-memory fakes. The RFC 4.2 example end to end: happy path, failing test ->
// guard miss with the resume command, resume from the failing step; ambiguity, timeout, wall budget, refused cwd; resume refusals.
import { describe, expect, it, vi } from "vitest";
import { EdgRunner, runFromDocument, validateGraph, type GraphId, type GraphRun, type GraphSpec, type RunnerResult, type StepId } from "../src/domain/edg/ports.js";
import { newRun } from "../src/domain/edg/edg-run.js";
import { FakeExecutor, FakeSeatGuard, FakeSelector, FakeWorkingDirectory, MemoryStore, SequenceIds, SteppingClock, type Scripted } from "./helpers/edg-fakes.js";

function example(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1, label: "verify-and-handoff-q123",
    nodes: [
      { id: "build", kind: "exec", argv: ["npm", "run", "build"] },
      { id: "lint", kind: "exec", depends_on: ["build"], parallel_safe: true, argv: ["npm", "run", "lint"] },
      { id: "test", kind: "exec", depends_on: ["build"], parallel_safe: true, argv: ["npx", "vitest", "run", "x.test.ts"] },
      { id: "handoff", kind: "exec", depends_on: ["lint", "test"], guard: { op: "all_deps_exit_code", eq: 0 }, argv: ["rig", "queue", "handoff", "q1"] },
    ],
    ...extra,
  };
}

function harness(script: Record<string, Scripted> = {}, selector?: FakeSelector) {
  const clock = new SteppingClock();
  const executor = new FakeExecutor(script, clock);
  const store = new MemoryStore();
  const runner = new EdgRunner({ executor, store, workingDirectory: new FakeWorkingDirectory(), seatGuard: new FakeSeatGuard(), clock, ids: new SequenceIds(), ...(selector ? { selector } : {}) });
  return { clock, executor, store, runner };
}

function finished(result: RunnerResult): Extract<RunnerResult, { kind: "finished" }> {
  if (result.kind !== "finished") throw new Error(`expected a finished run: ${JSON.stringify(result)}`);
  return result;
}
const id = (text: string): StepId => text as StepId;
const failingTest: Record<string, Scripted> = { "npx vitest run x.test.ts": { outcome: { kind: "exited", code: 1 }, stderr: "AssertionError: expected 2 to be 3", stdout: "1 failed" } };

describe("EdgRunner on fakes", () => {
  it.each([{}, failingTest])("reports only after saving, and a reporter failure cannot change the run or its documents", async (script) => {
    const make = (fail: boolean) => {
      const clock = new SteppingClock(); const store = new MemoryStore(); const failures: unknown[] = [];
      const reports: string[] = [];
      const runner = new EdgRunner({ executor: new FakeExecutor(script, clock), store, workingDirectory: new FakeWorkingDirectory(), seatGuard: new FakeSeatGuard(), clock,
        ids: new SequenceIds(), reportOwner: "dev-impl@rig", reporter: { report: ({ run }) => {
          expect(store.read(run.graphId, "run")).toContain(`"status": "${run.status}"`);
          reports.push(run.graphId);
          return fail ? Promise.reject(new Error("offline")) : Promise.resolve();
        } }, reportFailure: error => { failures.push(error); } });
      return { store, reports, failures, runner };
    };
    const ok = make(false); const down = make(true);
    const result = await ok.runner.run(example()); const failedReport = await down.runner.run(example());
    expect(failedReport).toEqual(result);
    expect([...down.store.docs]).toEqual([...ok.store.docs]);
    expect(ok.reports).toEqual(["g1"]); expect(down.reports).toEqual(["g1"]);
    expect(down.failures).toHaveLength(1);
  });

  it("contains a synchronously throwing reporter, a late-rejecting reporter, and a throwing reportFailure callback", async () => {
    const runWith = async (
      reporter: { report: () => Promise<void> },
      reportFailure?: (error: unknown) => void,
    ) => {
      const clock = new SteppingClock();
      const store = new MemoryStore();
      const runner = new EdgRunner({
        executor: new FakeExecutor({}, clock),
        store,
        workingDirectory: new FakeWorkingDirectory(), seatGuard: new FakeSeatGuard(),
        clock,
        ids: new SequenceIds(),
        reportOwner: "dev-impl@rig",
        reporter,
        ...(reportFailure ? { reportFailure } : {}),
      });
      const result = await runner.run(example());
      return { result, docs: [...store.docs] };
    };

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const baseline = await runWith({ report: () => Promise.resolve() });

      const syncFailures: unknown[] = [];
      const syncThrow = await runWith(
        { report: () => { throw new Error("sync reporter boom"); } },
        (err) => { syncFailures.push(err); },
      );
      expect(syncThrow).toEqual(baseline);
      expect(syncFailures).toHaveLength(1);

      const lateFailures: unknown[] = [];
      const lateReject = await runWith(
        { report: () => new Promise<void>((_, reject) => { setTimeout(() => { reject(new Error("late reporter boom")); }, 10); }) },
        (err) => { lateFailures.push(err); },
      );
      expect(lateReject).toEqual(baseline);
      expect(lateFailures).toHaveLength(1);

      const throwingCallback = await runWith(
        { report: () => Promise.reject(new Error("reporter down")) },
        () => { throw new Error("reportFailure callback boom"); },
      );
      expect(throwingCallback).toEqual(baseline);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("retains the first reporting owner across resume with a different caller", async () => {
    const h = harness(); const owners: (string | null | undefined)[] = []; const creationTimes: (string | undefined)[] = [];
    const first = new EdgRunner({ executor: h.executor, store: h.store, workingDirectory: new FakeWorkingDirectory(), seatGuard: new FakeSeatGuard(),
      clock: h.clock, ids: new SequenceIds(), reportOwner: "first@rig", reporter: { report: ({ run }) => { owners.push(run.reportOwner); creationTimes.push(run.reportCreatedAt); return Promise.resolve(); } } });
    expect((await first.run({})).kind).toBe("refused"); expect(owners).toEqual([]);
    finished(await first.run(example()));
    first.inspect("g1" as GraphId);
    const later = new EdgRunner({ executor: h.executor, store: h.store, workingDirectory: new FakeWorkingDirectory(), seatGuard: new FakeSeatGuard(), clock: h.clock,
      ids: new SequenceIds(), reportOwner: "later@rig", reporter: { report: ({ run }) => { owners.push(run.reportOwner); creationTimes.push(run.reportCreatedAt); return Promise.resolve(); } } });
    const result = finished(await later.resume("g1" as GraphId, id("build")));
    finished(await later.resume("g1" as GraphId, id("build")));
    expect(result.run.reportOwner).toBe("first@rig"); expect(owners).toEqual(["first@rig", "first@rig", "first@rig"]);
    expect(creationTimes).toHaveLength(3); expect(creationTimes.every(value => value === creationTimes[0])).toBe(true);
  });
  it("happy path: every step runs once, in dependency order, lint and test as one batch; 3 certificates (every step after the first receipt)", async () => {
    const h = harness();
    const r = finished(await h.runner.run(example()));
    expect(r.run.status).toBe("complete");
    expect(h.executor.ran()).toEqual(["npm run build", "npm run lint", "npx vitest run x.test.ts", "rig queue handoff q1"]);
    expect(r.run.certificates.map((c) => c.stepId)).toEqual(["lint", "test", "handoff"]);
    expect(r.run.certificates.every((c) => c.selectorKind === "deterministic" && c.selectorTokens === 0 && c.bypassedBoundary === "in_seat_turn")).toBe(true);
    expect(r.graphId).toBe("g1");
    expect(r.packet).toContain("graph g1 attempt 1: complete");
    expect(r.packet).not.toContain("resume:");
  });

  it("a failing test: handoff is a guard miss, the attempt halts, and the packet names the exact resume command and the failure", async () => {
    const h = harness(failingTest);
    const r = finished(await h.runner.run(example()));
    expect(r.run.status).toBe("halted");
    expect(r.run.halt).toEqual({ kind: "guard_miss", step: "handoff" });
    expect(h.executor.ran()).not.toContain("rig queue handoff q1");
    expect(r.packet).toContain("resume: rig graph resume g1 --from test");
    expect(r.packet).toContain("handoff: skipped (guard miss)");
    expect(r.packet).toContain("test: exit 1");
    expect(r.packet).toContain("AssertionError: expected 2 to be 3");
    expect(r.packet).toContain("spill test: /spill/g1/test.1.out /spill/g1/test.1.err");
  });

  it("resume --from test reruns test and handoff only, keeps build and lint's receipts, and completes", async () => {
    const h = harness(failingTest);
    finished(await h.runner.run(example()));
    const fixed = harness();  // the same store, a fixed program: rebuild the runner over the first harness's store
    const runner = new EdgRunner({ executor: fixed.executor, store: h.store, workingDirectory: new FakeWorkingDirectory(), seatGuard: new FakeSeatGuard(), clock: fixed.clock, ids: new SequenceIds() });
    const r = finished(await runner.resume("g1" as GraphId, id("test")));
    expect(fixed.executor.ran()).toEqual(["npx vitest run x.test.ts", "rig queue handoff q1"]);
    expect(r.run.status).toBe("complete");
    expect(r.run.attempt).toBe(2);
    const build = r.run.steps.find((s) => s.stepId === "build");
    expect(build?.receipt?.attempt).toBe(1);  // kept from attempt 1
    expect(r.run.certificates.filter((c) => c.attempt === 2).map((c) => c.stepId)).toEqual(["handoff"]);  // test is the attempt's first dispatch
  });

  it("resume from the root of a completed graph runs every step again, grandchildren included", async () => {
    const h = harness();
    finished(await h.runner.run(example()));
    const again = harness();
    const runner = new EdgRunner({ executor: again.executor, store: h.store, workingDirectory: new FakeWorkingDirectory(), seatGuard: new FakeSeatGuard(), clock: again.clock, ids: new SequenceIds() });
    const r = finished(await runner.resume("g1" as GraphId, id("build")));
    expect(again.executor.ran()).toEqual(["npm run build", "npm run lint", "npx vitest run x.test.ts", "rig queue handoff q1"]);
    expect(r.run.steps.every((s) => s.receipt?.attempt === 2)).toBe(true);
  });

  it("two eligible steps that are not all parallel_safe halt as ambiguous under fail_closed, and nothing after them runs", async () => {
    const graph = example();
    const nodes = graph["nodes"] as Record<string, unknown>[];
    nodes[1] = { ...nodes[1], parallel_safe: false };
    const h = harness();
    const r = finished(await h.runner.run(graph));
    expect(r.run.halt).toMatchObject({ kind: "ambiguous", eligible: ["lint", "test"] });
    expect(h.executor.ran()).toEqual(["npm run build"]);
  });

  it("conflict_policy jev: the selector's choice runs (certificate says jev, tokens unmeasured); an abstention or no selector halts", async () => {
    const graph = example({ conflict_policy: "jev" });
    const nodes = graph["nodes"] as Record<string, unknown>[];
    nodes[1] = { ...nodes[1], parallel_safe: false };
    const chooser = new FakeSelector((eligible) => ({ kind: "chose", step: eligible[1] ?? id("none") }));
    const h = harness({}, chooser);
    const r = finished(await h.runner.run(graph));
    expect(chooser.asked[0]).toEqual(["lint", "test"]);
    const testCert = r.run.certificates.find((c) => c.stepId === "test");
    expect(testCert).toMatchObject({ selectorKind: "jev", selectorTokens: "unmeasured" });
    expect(r.run.status).toBe("complete");

    const abstains = harness({}, new FakeSelector(() => ({ kind: "abstained", reason: "unsure" })));
    expect(finished(await abstains.runner.run(graph)).run.halt).toMatchObject({ kind: "ambiguous", detail: "the selector abstained: unsure" });
    const none = harness();
    expect(finished(await none.runner.run(graph)).run.halt).toMatchObject({ kind: "ambiguous" });
    const liar = harness({}, new FakeSelector(() => ({ kind: "chose", step: id("handoff") })));
    expect(finished(await liar.runner.run(graph)).run.halt).toMatchObject({ kind: "ambiguous", detail: "the selector named a step that is not eligible" });
  });

  it("a timed-out step halts the attempt; its dependents never run", async () => {
    const h = harness({ "npm run build": { outcome: { kind: "timed_out" } } });
    const r = finished(await h.runner.run(example()));
    expect(r.run.halt).toEqual({ kind: "timed_out", step: "build" });
    expect(h.executor.ran()).toEqual(["npm run build"]);
    expect(r.packet).toContain("resume: rig graph resume g1 --from build");
  });

  it("a step's timeout is cut to the wall budget left, and a spent budget halts before dispatch", async () => {
    // Each clock read moves 1 s. Reads: attempt start t0; a's budget check t1 (4 s left, its own 4 s timeout stands); a's start and end
    // t2, t3; b's budget check t4: 1 s left, so b gets 1 s, not its own 4 s. (The validator already caps a timeout at max_wall_ms, so only
    // elapsed time can show the cut.)
    const h = harness();
    finished(await h.runner.run({ version: 1, limits: { max_wall_ms: 5_000 }, nodes: [
      { id: "a", kind: "exec", argv: ["a"], timeout_ms: 4_000 },
      { id: "b", kind: "exec", depends_on: ["a"], argv: ["b"], timeout_ms: 4_000 },
    ] }));
    expect(h.executor.calls.map((c) => c.timeoutMs)).toEqual([4_000, 1_000]);
    const graph = example({ limits: { max_wall_ms: 5_000 } });
    const slow = harness();
    slow.clock.stepMs = 3_000;  // every clock read moves 3 s: the budget is spent before the second batch
    const r = finished(await slow.runner.run(graph));
    expect(r.run.halt).toEqual({ kind: "wall_budget" });
  });

  it("a refused cwd halts before anything in its batch runs", async () => {
    const h = harness();
    const r = finished(await h.runner.run({ version: 1, nodes: [{ id: "a", kind: "exec", argv: ["true"], cwd: "escape" }] }));
    expect(r.run.halt).toMatchObject({ kind: "cwd_refused", step: "a" });
    expect(h.executor.calls).toEqual([]);
  });

  it("the step's environment rule and argv reach the executor unchanged", async () => {
    const h = harness();
    finished(await h.runner.run({ version: 1, nodes: [
      { id: "a", kind: "exec", argv: ["sh", "-c", "echo $X; rm *"], env_allowlist: ["PATH", "X"], cwd: "pkg" },
      { id: "b", kind: "exec", depends_on: ["a"], argv: ["true"] },
    ] }));
    expect(h.executor.calls[0]).toMatchObject({ argv: ["sh", "-c", "echo $X; rm *"], env: { kind: "allowlist", names: ["PATH", "X"] }, cwd: "/work/pkg" });
    expect(h.executor.calls[1]).toMatchObject({ env: { kind: "inherit" }, cwd: "/work" });
  });

  it("an invalid graph is refused with its invariants and no run is stored", async () => {
    const h = harness();
    const r = await h.runner.run({ version: 1, nodes: [{ id: "a", kind: "exec", argv: [] }] });
    expect(r).toMatchObject({ kind: "refused", code: "invalid_graph" });
    expect(h.store.docs.size).toBe(0);
  });

  it("refuses a second run under the same graph_id, a locked graph, an unknown graph or step, and a changed spec", async () => {
    const h = harness(failingTest);
    finished(await h.runner.run(example({ graph_id: "fixed" })));
    expect(await h.runner.run(example({ graph_id: "fixed" }))).toMatchObject({ kind: "refused", code: "exists" });
    h.store.lock("fixed" as GraphId);
    expect(await h.runner.resume("fixed" as GraphId, id("test"))).toMatchObject({ kind: "refused", code: "locked" });
    h.store.unlock("fixed" as GraphId);
    expect(await h.runner.resume("nope" as GraphId, id("test"))).toMatchObject({ kind: "refused", code: "unknown_graph" });
    expect(await h.runner.resume("fixed" as GraphId, id("ghost"))).toMatchObject({ kind: "refused", code: "unknown_step" });
    const spec = JSON.parse(h.store.read("fixed" as GraphId, "spec") ?? "{}") as Record<string, unknown>;
    h.store.write("fixed" as GraphId, "spec", JSON.stringify({ ...spec, label: "edited" }));
    expect(await h.runner.resume("fixed" as GraphId, id("test"))).toMatchObject({ kind: "refused", code: "spec_changed" });
    expect(h.store.locks.size).toBe(0);  // every path unlocked
  });

  it("the stored run reads back whole; a damaged document is refused, never half-read", async () => {
    const h = harness(failingTest);
    const r = finished(await h.runner.run(example()));
    const text = h.store.read("g1" as GraphId, "run") ?? "";
    expect(runFromDocument(text)).toEqual(r.run);
    expect(runFromDocument("{}")).toBeNull();
    expect(runFromDocument(text.replace('"attempt": 1', '"attempt": 0'))).toBeNull();
    expect(runFromDocument(text.replace('"state": "ran"', '"state": "done"'))).toBeNull();
    h.store.write("g1" as GraphId, "run", "{");
    expect(await h.runner.resume("g1" as GraphId, id("test"))).toMatchObject({ kind: "refused", code: "unreadable_run" });
    expect(h.runner.inspect("g1" as GraphId)).toMatchObject({ kind: "refused", code: "unreadable_run" });
  });

  it("inspect returns the stored run and its packet without running anything", async () => {
    const h = harness(failingTest);
    const r = finished(await h.runner.run(example()));
    const calls = h.executor.calls.length;
    const seen = finished(h.runner.inspect("g1" as GraphId));
    expect(seen.run).toEqual(r.run);
    expect(seen.packet).toBe(r.packet);
    expect(h.executor.calls.length).toBe(calls);
  });

  it("workspaces-mcmdo: refuses tampered run.json (mismatched graphId, step set, receipts, certificates, halt, bad id syntax) and spec graph_id mismatch without cross-graph store access", async () => {
    const h = harness();
    finished(await h.runner.run(example())); // minted id "g1" (no graph_id in spec)
    finished(await h.runner.run(example({ graph_id: "victim" })));

    const origG1Run = h.store.read("g1" as GraphId, "run") ?? "";
    const origG1Spec = h.store.read("g1" as GraphId, "spec") ?? "";
    const origVictimRun = h.store.read("victim" as GraphId, "run") ?? "";
    const origVictimSpec = h.store.read("victim" as GraphId, "spec") ?? "";

    const parsed = (): {
      graphId: string;
      graphHash: string;
      steps: Record<string, unknown>[];
      certificates: Record<string, unknown>[];
      [k: string]: unknown;
    } => JSON.parse(origG1Run) as {
      graphId: string;
      graphHash: string;
      steps: Record<string, unknown>[];
      certificates: Record<string, unknown>[];
      [k: string]: unknown;
    };

    // 1. Mismatched run.graphId (matching cert graphIds too so parseRun succeeds and load/runMatchesGraph must refuse).
    const crossGraph = parsed();
    crossGraph.graphId = "victim";
    crossGraph.certificates = crossGraph.certificates.map((c) => ({ ...c, graphId: "victim" }));
    h.store.write("g1" as GraphId, "run", JSON.stringify(crossGraph));
    const callsBefore = h.executor.calls.length;
    const crossResume = await h.runner.resume("g1" as GraphId, id("test"));
    expect(crossResume).toMatchObject({ kind: "refused", code: "unreadable_run" });
    if (crossResume.kind === "refused" && crossResume.code === "unreadable_run") {
      expect(crossResume.message).toContain("victim");
    }
    expect(h.runner.inspect("g1" as GraphId)).toMatchObject({ kind: "refused", code: "unreadable_run" });
    expect(h.store.read("victim" as GraphId, "run")).toBe(origVictimRun);
    expect(h.store.read("victim" as GraphId, "spec")).toBe(origVictimSpec);
    expect(h.executor.calls.length).toBe(callsBefore);
    expect(h.store.locks.size).toBe(0);

    // 2. Step set tampering (missing, extra, renamed, reordered, duplicate) and internal parseRun invariants.
    const stepTamperCases: { name: string; doc: Record<string, unknown>; parseReturnsNull: boolean }[] = [
      {
        name: "missing step",
        doc: { ...parsed(), steps: parsed().steps.slice(0, 3), certificates: [] },
        parseReturnsNull: false,
      },
      {
        name: "extra step",
        doc: { ...parsed(), status: "running", steps: [...parsed().steps, { stepId: "rogue", state: "pending" }] },
        parseReturnsNull: false,
      },
      {
        name: "renamed step",
        doc: { ...parsed(), status: "running", steps: [...parsed().steps.slice(0, 3), { stepId: "rogue", state: "pending" }], certificates: [] },
        parseReturnsNull: false,
      },
      {
        name: "reordered steps",
        doc: { ...parsed(), steps: [parsed().steps[1], parsed().steps[0], parsed().steps[2], parsed().steps[3]] },
        parseReturnsNull: false,
      },
      {
        name: "duplicate step",
        doc: { ...parsed(), steps: [parsed().steps[0], parsed().steps[0], parsed().steps[2], parsed().steps[3]], certificates: [] },
        parseReturnsNull: true,
      },
      {
        name: "invalid graphId syntax",
        doc: { ...parsed(), graphId: "../escape", certificates: [] },
        parseReturnsNull: true,
      },
      {
        name: "invalid stepId syntax",
        doc: { ...parsed(), steps: [...parsed().steps.slice(0, 3), { stepId: "BAD_STEP", state: "pending" }], certificates: [] },
        parseReturnsNull: true,
      },
      {
        name: "receipt stepId mismatch",
        doc: (() => {
          const d = parsed();
          const first = d.steps[0] as { receipt: Record<string, unknown>; [k: string]: unknown };
          d.steps[0] = { ...first, receipt: { ...first.receipt, stepId: "test" } };
          return d;
        })(),
        parseReturnsNull: true,
      },
      {
        name: "certificate graphId mismatch",
        doc: (() => {
          const d = parsed();
          d.certificates[0] = { ...d.certificates[0], graphId: "victim" };
          return d;
        })(),
        parseReturnsNull: true,
      },
      {
        name: "certificate graphHash mismatch",
        doc: (() => {
          const d = parsed();
          d.certificates[0] = { ...d.certificates[0], graphHash: "0".repeat(64) };
          return d;
        })(),
        parseReturnsNull: true,
      },
      {
        name: "certificate stepId unknown",
        doc: (() => {
          const d = parsed();
          d.certificates[0] = { ...d.certificates[0], stepId: "rogue" };
          return d;
        })(),
        parseReturnsNull: true,
      },
      {
        name: "halt step unknown",
        doc: { ...parsed(), status: "halted", halt: { kind: "guard_miss", step: "rogue" } },
        parseReturnsNull: true,
      },
      {
        name: "halt ambiguous empty eligible",
        doc: { ...parsed(), status: "halted", halt: { kind: "ambiguous", eligible: [], detail: "x" } },
        parseReturnsNull: true,
      },
      {
        name: "halt ambiguous unknown eligible",
        doc: { ...parsed(), status: "halted", halt: { kind: "ambiguous", eligible: ["rogue"], detail: "x" } },
        parseReturnsNull: true,
      },
      // workspaces-ueusm (F508): status/halt/steps contradictions, attempt bounds, and dependsOn closure.
      {
        name: "complete with pending step",
        doc: { ...parsed(), status: "complete", steps: [...parsed().steps.slice(0, 3), { stepId: "handoff", state: "pending" }] },
        parseReturnsNull: true,
      },
      {
        name: "complete with skipped step",
        doc: { ...parsed(), status: "complete", steps: [...parsed().steps.slice(0, 3), { stepId: "handoff", state: "skipped" }] },
        parseReturnsNull: true,
      },
      {
        name: "halted without halt reason",
        doc: { ...parsed(), status: "halted" },
        parseReturnsNull: true,
      },
      {
        name: "complete with halt reason",
        doc: { ...parsed(), status: "complete", halt: { kind: "wall_budget" } },
        parseReturnsNull: true,
      },
      {
        name: "running with halt reason",
        doc: { ...parsed(), status: "running", halt: { kind: "wall_budget" } },
        parseReturnsNull: true,
      },
      {
        name: "running with skipped step",
        doc: { ...parsed(), status: "running", steps: [...parsed().steps.slice(0, 3), { stepId: "handoff", state: "skipped" }] },
        parseReturnsNull: true,
      },
      {
        name: "receipt attempt exceeds run attempt",
        doc: (() => {
          const d = parsed();
          const first = d.steps[0] as { receipt: Record<string, unknown>; [k: string]: unknown };
          d.steps[0] = { ...first, receipt: { ...first.receipt, attempt: 9 } };
          return d;
        })(),
        parseReturnsNull: true,
      },
      {
        name: "certificate attempt exceeds run attempt",
        doc: (() => {
          const d = parsed();
          d.certificates[0] = { ...d.certificates[0], attempt: 9 };
          return d;
        })(),
        parseReturnsNull: true,
      },
      {
        name: "dependsOn closure violated (test ran while build pending)",
        doc: (() => {
          const d = parsed();
          d["status"] = "running";
          d.steps[0] = { stepId: "build", state: "pending" };
          return d;
        })(),
        parseReturnsNull: false,
      },
      {
        name: "dependsOn closure violated (test skipped while build pending)",
        doc: (() => {
          const d = parsed();
          d["status"] = "halted";
          d["halt"] = { kind: "guard_miss", step: "test" };
          d.steps[0] = { stepId: "build", state: "pending" };
          d.steps[1] = { stepId: "test", state: "skipped" };
          d.steps[2] = { stepId: "lint", state: "pending" };
          d.steps[3] = { stepId: "handoff", state: "pending" };
          return d;
        })(),
        parseReturnsNull: false,
      },
    ];

    for (const tc of stepTamperCases) {
      const json = JSON.stringify(tc.doc);
      if (tc.parseReturnsNull) {
        expect(runFromDocument(json), tc.name).toBeNull();
      } else {
        expect(runFromDocument(json), tc.name).not.toBeNull();
      }
      h.store.write("g1" as GraphId, "run", json);
      expect(await h.runner.resume("g1" as GraphId, id("test")), tc.name).toMatchObject({ kind: "refused", code: "unreadable_run" });
      expect(h.runner.inspect("g1" as GraphId), tc.name).toMatchObject({ kind: "refused", code: "unreadable_run" });
      expect(h.store.locks.size, tc.name).toBe(0);
    }

    // 3. Stored spec.json whose explicit graph_id disagrees with the folder graphId -> spec_changed.
    const copiedRun = JSON.parse(origVictimRun) as {
      graphId: string;
      certificates: Record<string, unknown>[];
      [k: string]: unknown;
    };
    copiedRun.graphId = "g1";
    copiedRun.certificates = copiedRun.certificates.map((c) => ({ ...c, graphId: "g1" }));
    h.store.write("g1" as GraphId, "spec", origVictimSpec);
    h.store.write("g1" as GraphId, "run", JSON.stringify(copiedRun));
    expect(await h.runner.resume("g1" as GraphId, id("test"))).toMatchObject({ kind: "refused", code: "spec_changed" });
    expect(h.runner.inspect("g1" as GraphId)).toMatchObject({ kind: "refused", code: "spec_changed" });
    expect(h.store.locks.size).toBe(0);

    // Restore g1 and verify normal inspect still works.
    h.store.write("g1" as GraphId, "spec", origG1Spec);
    h.store.write("g1" as GraphId, "run", origG1Run);
    expect(h.runner.inspect("g1" as GraphId).kind).toBe("finished");
  });

  it("workspaces-q0ygw.11 (mcmdo M3): attempt() saves run documents under the requested locked graphId, never the stored run.graphId", async () => {
    const h = harness();
    const checked = validateGraph(example());
    if (!checked.ok) throw new Error(`expected valid example graph: ${JSON.stringify(checked.refusals)}`);
    const lockedGraphId = "g-locked" as GraphId;
    const mismatchedRunGraphId = "victim" as GraphId;
    const start = newRun(checked.spec, mismatchedRunGraphId, h.clock.now());
    const writeSpy = vi.spyOn(h.store, "write");

    const attempt = (runner: unknown): ((graphId: GraphId, spec: GraphSpec, startRun: GraphRun) => Promise<RunnerResult>) => {
      const fn = (runner as Record<string, unknown>)["attempt"];
      if (typeof fn !== "function") throw new Error("EdgRunner.attempt missing");
      return fn.bind(runner) as (graphId: GraphId, spec: GraphSpec, startRun: GraphRun) => Promise<RunnerResult>;
    };

    const res = finished(await attempt(h.runner)(lockedGraphId, checked.spec, start));
    expect(res.graphId).toBe(lockedGraphId);
    const runWrites = writeSpy.mock.calls.filter(([, doc]) => doc === "run");
    expect(runWrites.length).toBeGreaterThan(0);
    for (const [writtenGraphId] of runWrites) {
      expect(writtenGraphId).toBe(lockedGraphId);
    }
    expect(h.store.read(lockedGraphId, "run")).toContain(`"status": "complete"`);
    expect(h.store.read(mismatchedRunGraphId, "run")).toBeNull();
  });
});
