// workspaces-q0ygw.1.2 (EDG U2): the GraphRun aggregate's own invariants, below the runner.
import { describe, expect, it } from "vitest";
import { validateGraph, type GraphId, type GraphSpec, type StepId, type StepObservation } from "../src/domain/edg/ports.js";
import { descendantsOf, newRun, resumedFrom, withRan } from "../src/domain/edg/edg-run.js";
import { instantOf } from "../src/domain/time-values.js";

function spec(): GraphSpec {
  const v = validateGraph({ version: 1, nodes: [
    { id: "a", kind: "exec", argv: ["a"] },
    { id: "b", kind: "exec", depends_on: ["a"], argv: ["b"] },
    { id: "c", kind: "exec", depends_on: ["b"], argv: ["c"] },
    { id: "d", kind: "exec", argv: ["d"] },
  ] });
  if (!v.ok) throw new Error("fixture graph refused");
  return v.spec;
}
const id = (text: string): StepId => text as StepId;
const gid = (text: string): GraphId => text as GraphId;
const at = instantOf(new Date("2026-12-14T12:00:00.000Z"));
const seen: StepObservation = { outcome: { kind: "exited", code: 0 }, stdoutTail: "", stderrTail: "", stdoutComplete: true, stderrComplete: true,
  stdoutBytes: 0, stderrBytes: 0, startedAt: at, finishedAt: at };
const spill = { stdoutPath: "/s/o", stderrPath: "/s/e" };

describe("GraphRun", () => {
  it("INV-AT-MOST-ONCE: a step that already ran in this attempt cannot run again", () => {
    const s = spec();
    const once = withRan(newRun(s, gid("g"), at), id("a"), seen, spill);
    expect(() => withRan(once, id("a"), seen, spill)).toThrow(/runs at most once per attempt/);
  });

  it("descendants are transitive; unrelated steps are not descendants", () => {
    expect([...descendantsOf(spec(), id("a"))].sort()).toEqual(["b", "c"]);
    expect([...descendantsOf(spec(), id("d"))]).toEqual([]);
  });

  it("resume from b: b and c return to pending, a and d keep their receipts, the attempt grows by one", () => {
    const s = spec();
    let run = newRun(s, gid("g"), at);
    for (const step of ["a", "b", "c", "d"]) run = withRan(run, id(step), seen, spill);
    const next = resumedFrom(s, run, id("b"), at);
    expect(next.attempt).toBe(2);
    expect(next.steps.map((r) => `${r.stepId}:${r.state}`)).toEqual(["a:ran", "b:pending", "c:pending", "d:ran"]);
  });
});
