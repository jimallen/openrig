// workspaces-2d9g9: a run whose failed step no guard read must not report complete. A failed step (exit non-zero, a signal, a failed spawn)
// is consumed only when a step that ran has a guard that READS its exit (always and all_deps_exit_code read every dependency; exit_code and
// exit_code_not read the step they name; and/or/not read the union of their operands; every other op reads no exit). Otherwise the
// attempt halts as unconsumed_failure, resumable, naming every such step.
import { describe, expect, it } from "vitest";
import { EdgRunner, runFromDocument, type RunnerResult, type StepId } from "../src/domain/edg/ports.js";
import { FakeExecutor, FakeSeatGuard, FakeWorkingDirectory, MemoryStore, SequenceIds, SteppingClock, type Scripted } from "./helpers/edg-fakes.js";

function harness(script: Record<string, Scripted> = {}) {
  const clock = new SteppingClock();
  const executor = new FakeExecutor(script, clock);
  const store = new MemoryStore();
  const runner = new EdgRunner({ executor, store, workingDirectory: new FakeWorkingDirectory(), seatGuard: new FakeSeatGuard(), clock, ids: new SequenceIds() });
  return { executor, store, runner };
}

function finished(result: RunnerResult): Extract<RunnerResult, { kind: "finished" }> {
  if (result.kind !== "finished") throw new Error("expected a finished run: " + JSON.stringify(result));
  return result;
}

const exit = (code: number): Scripted => ({ outcome: { kind: "exited", code }, stdout: "x", stderr: "lint: 3 problems" });
const node = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ id, kind: "exec", argv: [id], ...extra });
const graph = (...nodes: Record<string, unknown>[]): Record<string, unknown> => ({ version: 1, nodes });

describe("workspaces-2d9g9: an unconsumed failure halts the attempt", () => {
  it("RED: build -> lint, lint exits 1 and is a sink: halted unconsumed_failure naming lint, with the resume command", async () => {
    const h = harness({ lint: exit(1) });
    const r = finished(await h.runner.run(graph(node("build"), node("lint", { depends_on: ["build"] }))));
    expect(r.run.status).toBe("halted");
    expect(r.run.halt).toEqual({ kind: "unconsumed_failure", steps: ["lint"] });
    expect(r.run.steps.map((s) => s.state)).toEqual(["ran", "ran"]);
    expect(r.packet).toContain("attempt 1: halted: unconsumed failure at lint (no guard reads its exit)\n");
    expect(r.packet).toContain("resume: rig graph resume " + r.graphId + " --from lint\n");
    expect(r.packet).toContain("  lint: exit 1");
    expect(r.packet).toContain("lint: 3 problems");
  });

  it("RED (the dependency-edge rule): C depends on A and B but its guard reads only B; a failed A is unconsumed", async () => {
    const h = harness({ a: exit(1) });
    const r = finished(await h.runner.run(graph(node("a", { parallel_safe: true }), node("b", { parallel_safe: true }),
      node("c", { depends_on: ["a", "b"], guard: { op: "exit_code", node: "b", eq: 0 } }))));
    expect(h.executor.ran()).toEqual(["a", "b", "c"]);
    expect(r.run.status).toBe("halted");
    expect(r.run.halt).toEqual({ kind: "unconsumed_failure", steps: ["a"] });
  });

  it.each([
    ["always", { op: "always" }],
    ["exit_code eq 1", { op: "exit_code", node: "a", eq: 1 }],
    ["exit_code_not 0", { op: "exit_code_not", node: "a", neq: 0 }],
    ["all_deps_exit_code eq 1", { op: "all_deps_exit_code", eq: 1 }],
    ["or over a's exit", { op: "or", guards: [{ op: "exit_code", node: "a", eq: 0 }, { op: "exit_code", node: "a", eq: 1 }] }],
    ["not over a's exit", { op: "not", guard: { op: "exit_code", node: "a", eq: 0 } }],
    ["and with one operand reading a", { op: "and", guards: [{ op: "stdout_matches", node: "a", regex: "x" }, { op: "exit_code", node: "a", eq: 1 }] }],
  ])("a guard that reads the failed exit consumes it, and the run completes as before: %s", async (_name, guard) => {
    const h = harness({ a: exit(1) });
    const r = finished(await h.runner.run(graph(node("a"), node("after", { depends_on: ["a"], guard }))));
    expect(r.run.status).toBe("complete");
    expect(r.run.halt).toBeUndefined();
  });

  it.each([
    ["stdout_matches", { op: "stdout_matches", node: "a", regex: "x" }],
    ["stderr_matches", { op: "stderr_matches", node: "a", regex: "problems" }],
    ["stdout_not_matches", { op: "stdout_not_matches", node: "a", regex: "zzz" }],
    ["json_field_eq", { op: "json_field_eq", node: "a", path: ["ok"], value: true }],
    ["json_field_in", { op: "json_field_in", node: "a", path: ["ok"], values: [true] }],
    ["a guard on another dependency only", { op: "exit_code", node: "b", eq: 0 }],
  ])("a guard that reads no exit of the failed step leaves it unconsumed: %s", async (_name, guard) => {
    const h = harness({ a: { outcome: { kind: "exited", code: 1 }, stdout: '{"ok":true} x', stderr: "3 problems" } });
    const json = { a: { outcome: { kind: "exited", code: 1 }, stdout: '{"ok":true}', stderr: "3 problems" } } satisfies Record<string, Scripted>;
    const g = guard.op.startsWith("json_field") ? harness(json) : h;
    const r = finished(await g.runner.run(graph(node("a", { parallel_safe: true }), node("b", { parallel_safe: true }), node("after", { depends_on: ["a", "b"], guard }))));
    expect(r.run.steps.map((s) => s.state)).toEqual(["ran", "ran", "ran"]);
    expect(r.run.status).toBe("halted");
    expect(r.run.halt).toEqual({ kind: "unconsumed_failure", steps: ["a"] });
  });

  it("every unconsumed failure is named, in the graph's step order", async () => {
    const h = harness({ test: exit(1), lint: exit(2) });
    const r = finished(await h.runner.run(graph(node("build"), node("test", { depends_on: ["build"], parallel_safe: true }),
      node("lint", { depends_on: ["build"], parallel_safe: true }))));
    expect(r.run.halt).toEqual({ kind: "unconsumed_failure", steps: ["test", "lint"] });
    expect(r.packet).toContain("halted: unconsumed failures at test, lint (no guard reads their exit)\n");
    expect(r.packet).toContain("--from test\n");
  });

  it.each([
    ["a signal", { outcome: { kind: "signaled", signal: "SIGKILL" } }],
    ["a failed spawn", { outcome: { kind: "spawn_failed", reason: "ENOENT" } }],
  ] satisfies [string, Scripted][])("a sink that ended in %s is an unconsumed failure", async (_name, scripted) => {
    const h = harness({ lint: scripted });
    const r = finished(await h.runner.run(graph(node("build"), node("lint", { depends_on: ["build"] }))));
    expect(r.run.halt).toEqual({ kind: "unconsumed_failure", steps: ["lint"] });
  });

  it("a step that exits 0 everywhere completes; a lone failing step with no dependents halts", async () => {
    expect(finished(await harness().runner.run(graph(node("a"), node("b", { depends_on: ["a"] })))).run.status).toBe("complete");
    const lone = finished(await harness({ a: exit(3) }).runner.run(graph(node("a"))));
    expect(lone.run.halt).toEqual({ kind: "unconsumed_failure", steps: ["a"] });
  });

  it("resume --from the failed step reruns it alone; once it passes, the run completes", async () => {
    const h = harness({ lint: exit(1) });
    const spec = graph(node("build"), node("lint", { depends_on: ["build"] }));
    const first = finished(await h.runner.run(spec));
    expect(first.run.status).toBe("halted");
    const fixed = harness({});
    for (const [k, v] of h.store.docs) fixed.store.docs.set(k, v);
    const again = finished(await fixed.runner.resume(first.graphId, "lint" as StepId));
    expect(fixed.executor.ran()).toEqual(["lint"]);
    expect(again.run.status).toBe("complete");
    expect(again.run.attempt).toBe(2);
  });

  it("the run document keeps the halt, reads back whole, and refuses a halt that names no step, an unknown step, or a step that did not fail", async () => {
    const h = harness({ lint: exit(1) });
    const r = finished(await h.runner.run(graph(node("build"), node("lint", { depends_on: ["build"] }))));
    const text = h.store.read(r.graphId, "run");
    if (text === null) throw new Error("no run document");
    const back = runFromDocument(text);
    expect(back).toEqual(r.run);
    const doc = JSON.parse(text) as Record<string, unknown>;
    for (const steps of [[], ["nope"], ["build"]]) {
      expect(runFromDocument(JSON.stringify({ ...doc, halt: { kind: "unconsumed_failure", steps } }))).toBeNull();
    }
    expect(runFromDocument(JSON.stringify({ ...doc, halt: { kind: "unconsumed_failure" } }))).toBeNull();
    expect(runFromDocument(JSON.stringify({ ...doc, status: "complete", halt: undefined }))).not.toBeNull();
  });
});
