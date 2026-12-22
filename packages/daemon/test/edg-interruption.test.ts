// workspaces-wp0fx: the run's interruption on in-memory fakes. A step it stops keeps no receipt and stays pending; nothing more is
// dispatched; the run is saved as interrupted and every resume runs the stopped steps again. The real signals: packages/cli/test/graph-interrupt.test.ts.
import { describe, expect, it } from "vitest";
import {
  EdgRunner, fallbackCauseOfHalt, isFallbackCause, runFromDocument, runToDocument,
  type GraphId, type RunInterruption, type RunnerResult, type StepExecution, type StepExecutor, type StepId, type StepObservation,
} from "../src/domain/edg/ports.js";
import { interrupted } from "../src/domain/edg/edg-run.js";
import { FakeExecutor, FakeSeatGuard, FakeSelector, FakeWorkingDirectory, MemoryStore, SequenceIds, SteppingClock } from "./helpers/edg-fakes.js";

const id = (text: string): StepId => text as StepId;
const node = (name: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({ id: name, kind: "exec", argv: [name], ...extra });

/** stops: programs the interruption stops while they run. signalDuring: the signal comes as that program finishes by itself. before: it came first. */
function harness(opts: { readonly stops?: readonly string[]; readonly signalDuring?: string; readonly before?: boolean; readonly fails?: string; readonly selector?: (interrupt: () => void) => FakeSelector }) {
  const clock = new SteppingClock();
  const inner = new FakeExecutor(opts.fails === undefined ? {} : { [opts.fails]: { outcome: { kind: "exited", code: 1 } } }, clock);
  let signal: string | null = opts.before === true ? "SIGINT" : null;
  const interruption: RunInterruption = { interruptedBy: () => signal };
  const executor: StepExecutor = {
    async execute(step: StepExecution, spill): Promise<StepObservation> {
      const seen = await inner.execute(step, spill);
      const program = step.argv[0] ?? "";
      if (opts.signalDuring === program) signal = "SIGINT";
      if (opts.stops?.includes(program) !== true) return seen;
      signal = "SIGINT";
      return { ...seen, interruptedBy: "SIGINT" };
    },
  };
  const store = new MemoryStore();
  const ports = { store, workingDirectory: new FakeWorkingDirectory(), seatGuard: new FakeSeatGuard(), clock, ids: new SequenceIds() };
  const selector = opts.selector?.(() => { signal = "SIGINT"; });
  return { store, ran: () => inner.ran(), runner: new EdgRunner({ ...ports, executor, interruption, ...(selector ? { selector } : {}) }),
    calm: new EdgRunner({ ...ports, executor: inner }) };
}
function finished(result: RunnerResult): Extract<RunnerResult, { kind: "finished" }> {
  if (result.kind !== "finished") throw new Error(`expected a finished run: ${JSON.stringify(result)}`);
  return result;
}
const g1 = "g1" as GraphId;

describe("an interrupted run", () => {
  it("RED: a stopped step keeps no receipt, is still pending, and nothing after it runs, even when it exited 0", async () => {
    const h = harness({ stops: ["a"] });
    const r = finished(await h.runner.run({ version: 1, nodes: [node("a"), node("b", { depends_on: ["a"] })] }));
    expect(r.run).toMatchObject({ status: "halted", halt: { kind: "interrupted", signal: "SIGINT", steps: ["a"] }, steps: [{ stepId: "a", state: "pending" }, { stepId: "b", state: "pending" }] });
    expect(r.run.steps[0]?.receipt).toBeUndefined();
    expect(h.ran()).toEqual(["a"]);
    expect(r.packet).toContain("graph g1 attempt 1: halted: interrupted by SIGINT: stopped a\nresume: rig graph resume g1 --from a\n  a: stopped (interrupted)\n  b: not run\n");
    expect(runFromDocument(h.store.read(g1, "run") ?? "")?.halt).toEqual({ kind: "interrupted", signal: "SIGINT", steps: ["a"] });
  });

  it("a resume from a later step still runs the stopped step again", async () => {
    const h = harness({ stops: ["a"] });
    await h.runner.run({ version: 1, nodes: [node("a"), node("b", { depends_on: ["a"] })] });
    const again = finished(await h.calm.resume(g1, id("b")));
    expect(again.run.status).toBe("complete");
    expect(h.ran()).toEqual(["a", "a", "b"]);
  });

  it("parallel steps: the one that finished keeps its receipt, the stopped one does not, and resume starts at the stopped one", async () => {
    const h = harness({ stops: ["b"] });
    const r = finished(await h.runner.run({ version: 1, nodes: [node("a", { parallel_safe: true }), node("b", { parallel_safe: true }), node("c", { depends_on: ["a", "b"] })] }));
    expect(r.run.steps.map((s) => s.state)).toEqual(["ran", "pending", "pending"]);
    expect(r.packet).toContain("resume: rig graph resume g1 --from b\n");
    expect(finished(await h.calm.resume(g1, id("b"))).run.status).toBe("complete");
    expect(h.ran()).toEqual(["a", "b", "b", "c"]);
  });

  it("the resume hint names the stopped step, not one that failed before it", async () => {
    const h = harness({ stops: ["b"], fails: "a" });
    const r = finished(await h.runner.run({ version: 1, nodes: [node("a"), node("b", { depends_on: ["a"], guard: { op: "exit_code", node: "a", eq: 1 } })] }));
    expect(r.run.halt).toEqual({ kind: "interrupted", signal: "SIGINT", steps: ["b"] });
    expect(r.packet).toContain("resume: rig graph resume g1 --from b\n");
  });

  it("a signal between steps dispatches nothing more and names no stopped step; one that came first runs nothing", async () => {
    const between = harness({ signalDuring: "a" });
    const r = finished(await between.runner.run({ version: 1, nodes: [node("a"), node("b", { depends_on: ["a"] })] }));
    expect(r.run.halt).toEqual({ kind: "interrupted", signal: "SIGINT", steps: [] });
    expect(r.packet).toContain("halted: interrupted by SIGINT between steps\nresume: rig graph resume g1 --from b\n");
    expect(between.ran()).toEqual(["a"]);
    const first = harness({ before: true });
    expect(finished(await first.runner.run({ version: 1, nodes: [node("a")] })).run.halt).toEqual({ kind: "interrupted", signal: "SIGINT", steps: [] });
    expect(first.ran()).toEqual([]);
  });

  it("a signal that comes as the last step finishes leaves a complete run complete", async () => {
    const h = harness({ signalDuring: "a" });
    expect(finished(await h.runner.run({ version: 1, nodes: [node("a")] })).run.status).toBe("complete");
  });

  it("a signal while the selector chooses is an interruption, not an ambiguous choice", async () => {
    const h = harness({ selector: (interrupt) => new FakeSelector(() => { interrupt(); return { kind: "abstained", reason: "stopped" }; }) });
    const r = finished(await h.runner.run({ version: 1, conflict_policy: "jev", nodes: [node("a"), node("b")] }));
    expect(r.run.halt).toEqual({ kind: "interrupted", signal: "SIGINT", steps: [] });
    expect(h.ran()).toEqual([]);
  });

  it("the aggregate and the stored document hold only a real signal name and distinct pending steps", async () => {
    const h = harness({ stops: ["b"] });
    const { run } = finished(await h.runner.run({ version: 1, nodes: [node("a"), node("b", { depends_on: ["a"] })] }));
    expect(runFromDocument(runToDocument(run))).toEqual(run);
    const doc = JSON.parse(runToDocument(run)) as Record<string, unknown>;
    for (const halt of [
      { kind: "interrupted", signal: "SIGINT", steps: ["a"] }, { kind: "interrupted", signal: "SIGINT", steps: ["b", "b"] },
      { kind: "interrupted", signal: "SIGINT", steps: ["zz"] }, { kind: "interrupted", signal: "SIGINT" },
      { kind: "interrupted", signal: "SIGINT\nresume: x", steps: ["b"] }, { kind: "interrupted", steps: ["b"] },
    ]) expect(runFromDocument(JSON.stringify({ ...doc, halt })), JSON.stringify(halt)).toBeNull();
    expect(() => interrupted(run, "SIGINT", [id("a")])).toThrow(/still pending/);
    expect(() => interrupted(run, "nonsense", [id("b")])).toThrow(/names its signal/);
  });

  it("is reported to the daemon as its own fallback cause", () => {
    const cause = fallbackCauseOfHalt({ kind: "interrupted", signal: "SIGINT", steps: [] });
    expect(cause).toBe("interrupted");
    expect(isFallbackCause(cause)).toBe(true);
  });
});
