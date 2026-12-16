// workspaces-q0ygw.6: the runner holds every exec step to the seat guard before it runs anything, on run and on every resume.
// Domain use cases on in-memory fakes; the real guard adapter is pinned in rig-body-seat-guard.test.ts and end to end in the CLI's
// graph-seat-guard.test.ts.
import { describe, expect, it } from "vitest";
import { EdgRunner, type GraphId, type RunnerResult, type StepId } from "../src/domain/edg/ports.js";
import { FakeExecutor, FakeSeatGuard, FakeWorkingDirectory, MemoryStore, SequenceIds, SteppingClock } from "./helpers/edg-fakes.js";

const KILL = ["pkill", "-f", "x"];

function graph(graphId: string, middle: readonly string[] = ["echo", "two"]): Record<string, unknown> {
  return {
    version: 1, graph_id: graphId,
    nodes: [
      { id: "one", kind: "exec", argv: ["echo", "one"] },
      { id: "two", kind: "exec", depends_on: ["one"], argv: middle },
      { id: "three", kind: "exec", depends_on: ["two"], argv: ["echo", "three"] },
    ],
  };
}

const refusesKills = (argv: readonly string[]): string | null => (argv[0] === "pkill" ? `refused ${argv.join(" ")}` : null);

function runner(store: MemoryStore, guard: FakeSeatGuard, executor = new FakeExecutor({}, new SteppingClock())) {
  const clock = new SteppingClock();
  return { executor, runner: new EdgRunner({ executor, store, workingDirectory: new FakeWorkingDirectory(), seatGuard: guard, clock, ids: new SequenceIds() }) };
}

function refusal(result: RunnerResult): Extract<RunnerResult, { code: "guard_refused" }> {
  if (result.kind !== "refused" || result.code !== "guard_refused") throw new Error(`expected guard_refused: ${JSON.stringify(result)}`);
  return result;
}

describe("EdgRunner and the seat guard", () => {
  it("refuses a run whose exec step the guard refuses, before it locks, writes or runs anything", async () => {
    const store = new MemoryStore();
    const guard = new FakeSeatGuard(refusesKills);
    const { executor, runner: r } = runner(store, guard);
    const result = refusal(await r.run(graph("g-kill", KILL)));
    expect(result.refusals).toEqual([{ step: "two", reason: "refused pkill -f x" }]);
    expect(executor.calls).toEqual([]);
    expect([...store.docs]).toEqual([]);
    expect(store.lock("g-kill" as GraphId)).toBe(true);
  });

  it("asks the guard about every exec step's literal argv, in spec order, and lists every refusal", async () => {
    const guard = new FakeSeatGuard((argv) => (argv[1] !== "one" ? `no ${argv[1] ?? ""}` : null));
    const result = refusal(await runner(new MemoryStore(), guard).runner.run(graph("g-all")));
    expect(guard.asked).toEqual([["echo", "one"], ["echo", "two"], ["echo", "three"]]);
    expect(result.refusals.map((r) => r.step)).toEqual(["two", "three"]);
  });

  it("runs a graph the guard allows, exactly as before", async () => {
    const guard = new FakeSeatGuard();
    const { executor, runner: r } = runner(new MemoryStore(), guard);
    const result = await r.run(graph("g-ok"));
    expect(result.kind).toBe("finished");
    expect(executor.calls.map((c) => c.argv.join(" "))).toEqual(["echo one", "echo two", "echo three"]);
  });

  it("asks again on resume: a stored graph is refused by the guard installed now, and nothing reruns or is rewritten", async () => {
    const store = new MemoryStore();
    const clock = new SteppingClock();
    const executor = new FakeExecutor({ "echo two": { outcome: { kind: "exited", code: 1 } } }, clock);
    const first = runner(store, new FakeSeatGuard(), executor).runner;
    const ran = await first.run(graph("g-resume"));
    expect(ran.kind).toBe("finished");
    const callsBefore = executor.calls.length;
    const runDocBefore = store.read("g-resume" as GraphId, "run");

    const later = runner(store, new FakeSeatGuard((argv) => (argv[1] === "two" ? "refused now" : null)), executor).runner;
    const resumed = refusal(await later.resume("g-resume" as GraphId, "two" as StepId));
    expect(resumed.refusals).toEqual([{ step: "two", reason: "refused now" }]);
    expect(executor.calls.length).toBe(callsBefore);
    expect(store.read("g-resume" as GraphId, "run")).toBe(runDocBefore);
    expect(store.lock("g-resume" as GraphId)).toBe(true);
  });

  it("refuses a resume for any refused step of the graph, not only the steps the resume would rerun", async () => {
    const store = new MemoryStore();
    const first = runner(store, new FakeSeatGuard()).runner;
    expect((await first.run(graph("g-earlier"))).kind).toBe("finished");
    const later = runner(store, new FakeSeatGuard((argv) => (argv[1] === "one" ? "refused now" : null))).runner;
    expect(refusal(await later.resume("g-earlier" as GraphId, "three" as StepId)).refusals.map((r) => r.step)).toEqual(["one"]);
  });

  it("does not ask the guard to inspect a stored run: reading changes nothing", async () => {
    const store = new MemoryStore();
    expect((await runner(store, new FakeSeatGuard()).runner.run(graph("g-inspect"))).kind).toBe("finished");
    const guard = new FakeSeatGuard(() => "refuse everything");
    const inspected = runner(store, guard).runner.inspect("g-inspect" as GraphId);
    expect(inspected.kind).toBe("finished");
    expect(guard.asked).toEqual([]);
  });

  it("keeps the shape refusal first: an invalid graph is refused as invalid_graph without asking the guard", async () => {
    const guard = new FakeSeatGuard(() => "refuse everything");
    const result = await runner(new MemoryStore(), guard).runner.run({ version: 1, nodes: [] });
    expect(result).toMatchObject({ kind: "refused", code: "invalid_graph" });
    expect(guard.asked).toEqual([]);
  });
});

// workspaces-vqugr: a configured PreToolUse guard reads the event's cwd (bash-guard's rm-shared), so each step is put to the guard
// at the working directory it would run in: its confined cwd, or null when its cwd cannot be confined (that step is refused later).
describe("EdgRunner hands the seat guard each step's working directory", () => {
  it("passes the confined cwd of each exec step, and null for one that cannot be confined", async () => {
    const store = new MemoryStore();
    const guard = new FakeSeatGuard();
    const { runner: r } = runner(store, guard);
    await r.run({
      version: 1, graph_id: "g-cwd",
      nodes: [
        { id: "root", kind: "exec", argv: ["echo", "root"] },
        { id: "sub", kind: "exec", depends_on: ["root"], cwd: "pkg", argv: ["echo", "sub"] },
        { id: "out", kind: "exec", depends_on: ["sub"], cwd: "escape", argv: ["echo", "out"] },
      ],
    });
    expect(guard.asked).toEqual([["echo", "root"], ["echo", "sub"], ["echo", "out"]]);
    expect(guard.contexts).toEqual([{ cwd: "/work" }, { cwd: "/work/pkg" }, { cwd: null }]);
  });
});
