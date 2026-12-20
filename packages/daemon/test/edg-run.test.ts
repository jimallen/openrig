// workspaces-q0ygw.1.2 (EDG U2): the GraphRun aggregate's own invariants, below the runner.
import { describe, expect, it } from "vitest";
import { validateGraph, type GraphId, type GraphRun, type GraphRunBody, type GraphSpec, type StepId, type StepObservation } from "../src/domain/edg/ports.js";
import { completed, descendantsOf, fromDocument, halted, newRun, resumedFrom, runMatchesGraph, toDocument, withCertificate, withRan, withSkipped } from "../src/domain/edg/edg-run.js";
import { certificateFor } from "../src/domain/edg/edg-certificate.js";
import { instantOf } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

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

  it("workspaces-ueusm (F508): transition invariants refuse non-pending skip and incomplete completion", () => {
    const s = spec();
    const fresh = newRun(s, gid("g"), at);
    const ranA = withRan(fresh, id("a"), seen, spill);
    expect(() => withSkipped(ranA, id("a"))).toThrow(/pending/);
    const skippedB = withSkipped(ranA, id("b"));
    expect(() => withSkipped(skippedB, id("b"))).toThrow(/pending/);
    expect(() => withSkipped(fresh, id("missing"))).toThrow(/pending/);

    expect(() => completed(fresh)).toThrow(/complete/);
    expect(() => completed(ranA)).toThrow(/complete/);
    expect(() => completed(skippedB)).toThrow(/complete/);

    let allRan = fresh;
    for (const step of ["a", "b", "c", "d"]) allRan = withRan(allRan, id(step), seen, spill);
    expect(completed(allRan).status).toBe("complete");
  });

  it("workspaces-ueusm (F508): fromDocument refuses contradictory status/halt/steps and out-of-range attempt bounds", () => {
    const s = spec();
    let completeRun = newRun(s, gid("g"), at);
    for (const step of ["a", "b", "c", "d"]) completeRun = withRan(completeRun, id(step), seen, spill);
    const cert = certificateFor({
      graphId: completeRun.graphId,
      graphHash: completeRun.graphHash,
      step: must(s.steps[1]),
      attempt: 1,
      receipt: must(must(completeRun.steps[1]).receipt),
      predecessorReceipts: [must(must(completeRun.steps[0]).receipt)],
      selectorKind: "deterministic",
      createdAt: at,
    });
    completeRun = withCertificate(completed(completeRun), cert);
    const validComplete = JSON.parse(toDocument(completeRun)) as Record<string, unknown>;
    expect(fromDocument(JSON.stringify(validComplete))).not.toBeNull();

    const haltedRun = halted(withSkipped(withRan(newRun(s, gid("g"), at), id("a"), seen, spill), id("b")), {
      kind: "guard_miss",
      step: id("b"),
    });
    const validHalted = JSON.parse(toDocument(haltedRun)) as Record<string, unknown>;
    expect(fromDocument(JSON.stringify(validHalted))).not.toBeNull();

    const validRunning = JSON.parse(toDocument(withRan(newRun(s, gid("g"), at), id("a"), seen, spill))) as Record<string, unknown>;
    expect(fromDocument(JSON.stringify(validRunning))).not.toBeNull();

    const invalidCases: { name: string; doc: Record<string, unknown> }[] = [
      {
        name: "complete with pending step",
        doc: {
          ...validComplete,
          steps: [...(validComplete["steps"] as Record<string, unknown>[]).slice(0, 3), { stepId: "d", state: "pending" }],
        },
      },
      {
        name: "complete with skipped step",
        doc: {
          ...validComplete,
          steps: [...(validComplete["steps"] as Record<string, unknown>[]).slice(0, 3), { stepId: "d", state: "skipped" }],
        },
      },
      {
        name: "complete with empty steps",
        doc: { ...validComplete, steps: [], certificates: [] },
      },
      {
        name: "halted without halt reason",
        doc: (() => {
          const copy = { ...validHalted };
          delete copy["halt"];
          return copy;
        })(),
      },
      {
        name: "complete with halt reason present",
        doc: { ...validComplete, halt: { kind: "wall_budget" } },
      },
      {
        name: "running with halt reason present",
        doc: { ...validRunning, halt: { kind: "wall_budget" } },
      },
      {
        name: "running with skipped step",
        doc: {
          ...validRunning,
          steps: [
            (validRunning["steps"] as Record<string, unknown>[])[0],
            { stepId: "b", state: "skipped" },
            { stepId: "c", state: "pending" },
            { stepId: "d", state: "pending" },
          ],
        },
      },
      {
        name: "receipt attempt greater than run attempt",
        doc: (() => {
          const steps = (validComplete["steps"] as Record<string, unknown>[]).map((st, idx) =>
            idx === 0
              ? { ...st, receipt: { ...(st["receipt"] as Record<string, unknown>), attempt: 2 } }
              : st,
          );
          return { ...validComplete, attempt: 1, steps };
        })(),
      },
      {
        name: "certificate attempt greater than run attempt",
        doc: {
          ...validComplete,
          attempt: 1,
          certificates: [{ ...(validComplete["certificates"] as Record<string, unknown>[])[0], attempt: 2 }],
        },
      },
    ];

    for (const tc of invalidCases) {
      expect(fromDocument(JSON.stringify(tc.doc)), tc.name).toBeNull();
    }
  });

  it("workspaces-ueusm (F508): runMatchesGraph enforces dependsOn closure for ran and skipped steps", () => {
    const s = spec();
    let completeRun = newRun(s, gid("g"), at);
    for (const step of ["a", "b", "c", "d"]) completeRun = withRan(completeRun, id(step), seen, spill);
    const fullDoc = JSON.parse(toDocument(completeRun)) as { steps: Record<string, unknown>[]; [k: string]: unknown };

    // b depends on a; c depends on b.
    // Case 1: b is ran while a is pending (status: "running").
    const ranWithPendingDep = fromDocument(
      JSON.stringify({
        ...fullDoc,
        status: "running",
        steps: [{ stepId: "a", state: "pending" }, fullDoc.steps[1], { stepId: "c", state: "pending" }, { stepId: "d", state: "pending" }],
      }),
    );
    expect(ranWithPendingDep).not.toBeNull();
    const res1 = runMatchesGraph(must(ranWithPendingDep), gid("g"), s);
    expect(res1.ok).toBe(false);
    if (!res1.ok) expect(res1.reason).toContain('"b"');

    // Case 2: b is ran while a is skipped (status: "halted").
    const ranWithSkippedDep = fromDocument(
      JSON.stringify({
        ...fullDoc,
        status: "halted",
        halt: { kind: "guard_miss", step: "a" },
        steps: [{ stepId: "a", state: "skipped" }, fullDoc.steps[1], { stepId: "c", state: "pending" }, { stepId: "d", state: "pending" }],
      }),
    );
    expect(ranWithSkippedDep).not.toBeNull();
    const res2 = runMatchesGraph(must(ranWithSkippedDep), gid("g"), s);
    expect(res2.ok).toBe(false);

    // Case 3: b is skipped while a is pending (status: "halted").
    const skippedWithPendingDep = fromDocument(
      JSON.stringify({
        ...fullDoc,
        status: "halted",
        halt: { kind: "guard_miss", step: "b" },
        steps: [{ stepId: "a", state: "pending" }, { stepId: "b", state: "skipped" }, { stepId: "c", state: "pending" }, { stepId: "d", state: "pending" }],
      }),
    );
    expect(skippedWithPendingDep).not.toBeNull();
    const res3 = runMatchesGraph(must(skippedWithPendingDep), gid("g"), s);
    expect(res3.ok).toBe(false);

    // Positive control: a ran, b skipped (guard_miss), c and d pending -> valid closure.
    const validClosure = fromDocument(
      JSON.stringify({
        ...fullDoc,
        status: "halted",
        halt: { kind: "guard_miss", step: "b" },
        steps: [fullDoc.steps[0], { stepId: "b", state: "skipped" }, { stepId: "c", state: "pending" }, { stepId: "d", state: "pending" }],
      }),
    );
    expect(validClosure).not.toBeNull();
    expect(runMatchesGraph(must(validClosure), gid("g"), s)).toEqual({ ok: true });

    // Positive control: resumedFrom(s, complete, "b") keeps a & d ran, resets b & c pending -> valid closure.
    const resumed = resumedFrom(s, completeRun, id("b"), at);
    expect(runMatchesGraph(resumed, gid("g"), s)).toEqual({ ok: true });
    const typedCheck: GraphRun = resumed;
    expect(typedCheck.attempt).toBe(2);

    // Brand pin: a plain GraphRunBody literal cannot type as GraphRun (only edg-run.ts mints the brand).
    // If GraphRun ever loses its phantom brand, `GraphRunBody extends GraphRun` turns true and tsc fails here.
    type AssertFalse<T extends false> = T;
    const brandEnforced: AssertFalse<GraphRunBody extends GraphRun ? true : false> = false;
    expect(brandEnforced).toBe(false);
  });

  it("resumedFrom strips halt so a resumed halted run stays valid for fromDocument (workspaces-39r49 L775 1b)", () => {
    const s = spec();
    const afterA = withRan(newRun(s, gid("g"), at), id("a"), seen, spill);
    const haltedRun = halted(afterA, { kind: "guard_miss", step: id("b") });
    const resumed = resumedFrom(s, haltedRun, id("b"), at);

    expect("halt" in resumed).toBe(false);
    const doc = toDocument(resumed);
    expect("halt" in (JSON.parse(doc) as Record<string, unknown>)).toBe(false);
    const reloaded = fromDocument(doc);
    expect(reloaded).not.toBeNull();
    expect(reloaded?.status).toBe("running");
  });
});
