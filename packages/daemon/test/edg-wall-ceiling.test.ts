// workspaces-egtav: the host's EDG wall ceiling (INV-WALL-CEILING). A graph's max_wall_ms is bounded by the ceiling the host sets in
// policies.edg.max_wall_ceiling_ms (default 1_800_000, absolute cap 14_400_000), read through EdgWallPolicy; a step's timeout_ms stays
// bounded by its graph's max_wall_ms, and a resume is held to the ceiling in force now, not the one the graph first ran under.
import { describe, expect, it } from "vitest";
import { EDG_WALL_CEILING_MS, EdgRunner, EdgWallPolicy, validateGraph, type GraphId, type StepId } from "../src/domain/edg/ports.js";
import { timeTextOf } from "../src/domain/time-values.js";
import type { StoredEdgGraph } from "../src/domain/edg/edg-graph-store.js";
import { validateEdgSnapshot } from "../src/domain/edg/edg-snapshot-record.js";
import { FakeExecutor, FakeSeatGuard, FakeWorkingDirectory, MemoryStore, SequenceIds, SteppingClock } from "./helpers/edg-fakes.js";

function policyOf(raw: unknown): EdgWallPolicy {
  const reading = EdgWallPolicy.read(raw);
  if (!reading.ok) throw new Error(`expected a policy from ${JSON.stringify(raw)}: ${reading.error}`);
  return reading.policy;
}

function longGraph(maxWallMs: number, timeoutMs: number): Record<string, unknown> {
  return { version: 1, limits: { max_wall_ms: maxWallMs }, nodes: [{ id: "chunk", kind: "exec", argv: ["xcodebuild", "test"], timeout_ms: timeoutMs }] };
}

function harness(policy: { current: EdgWallPolicy } | null) {
  const clock = new SteppingClock();
  const executor = new FakeExecutor({}, clock);
  const store = new MemoryStore();
  const runner = new EdgRunner({ executor, store, workingDirectory: new FakeWorkingDirectory(), seatGuard: new FakeSeatGuard(), clock, ids: new SequenceIds(),
    ...(policy ? { wallPolicy: () => policy.current } : {}) });
  return { executor, store, runner };
}

describe("EdgWallPolicy: the host's wall ceiling, read from its setting", () => {
  it("unset is the 30-minute default; the absolute cap is four hours", () => {
    expect(EDG_WALL_CEILING_MS).toEqual({ default: 1_800_000, absolute: 14_400_000 });
    expect(policyOf(undefined).maxWallCeilingMs).toBe(1_800_000);
    expect(policyOf("").maxWallCeilingMs).toBe(1_800_000);
    expect(EdgWallPolicy.default.maxWallCeilingMs).toBe(1_800_000);
    expect(EdgWallPolicy.absolute.maxWallCeilingMs).toBe(14_400_000);
  });

  it.each([[1_800_000, 1_800_000], [3_600_000, 3_600_000], ["3600000", 3_600_000], [14_400_000, 14_400_000], ["14400000", 14_400_000]])(
    "accepts %j as a ceiling of %d", (raw, ms) => {
      expect(policyOf(raw).maxWallCeilingMs).toBe(ms);
    });

  it.each([14_400_001, "14400001", 1_799_999, "1799999", 0, -1, 3_600_000.5, "3600000.5", "1h", "12abc", " 3600000", true, null, {}])(
    "refuses %j, never clamping it", (raw) => {
      const reading = EdgWallPolicy.read(raw);
      expect(reading.ok).toBe(false);
      if (!reading.ok) expect(reading.error).toContain("1800000..14400000");
    });
});

describe("validateGraph under a wall policy", () => {
  it("a raised ceiling admits a graph up to it and a step timeout up to the graph's wall", () => {
    const checked = validateGraph(longGraph(3_600_000, 2_700_000), policyOf(3_600_000));
    expect(checked.ok).toBe(true);
    if (checked.ok) {
      expect(checked.spec.limits.maxWallMs).toBe(3_600_000);
      expect(checked.spec.steps[0]).toMatchObject({ timeoutMs: 2_700_000 });
    }
  });

  it("over the raised ceiling is refused as a limit, naming the ceiling in force", () => {
    const checked = validateGraph(longGraph(3_600_001, 60_000), policyOf(3_600_000));
    expect(checked.ok).toBe(false);
    if (!checked.ok) expect(checked.refusals).toEqual([{ code: "limit", at: "$.limits.max_wall_ms", message: "must be within 1000..3600000; it is not clamped" }]);
  });

  it("with no policy, and under the default policy, 30 minutes is still the ceiling", () => {
    for (const checked of [validateGraph(longGraph(1_800_001, 60_000)), validateGraph(longGraph(1_800_001, 60_000), EdgWallPolicy.default)]) {
      expect(checked.ok).toBe(false);
      if (!checked.ok) expect(checked.refusals.map((r) => r.at)).toEqual(["$.limits.max_wall_ms"]);
    }
    expect(validateGraph(longGraph(1_800_000, 1_800_000)).ok).toBe(true);
  });

  it("the policy is not part of the graph: its hash is the same under any ceiling that admits it", () => {
    const a = validateGraph(longGraph(1_800_000, 60_000));
    const b = validateGraph(longGraph(1_800_000, 60_000), EdgWallPolicy.absolute);
    expect(a.ok && b.ok && a.spec.graphHash === b.spec.graphHash).toBe(true);
  });
});

describe("EdgRunner under the host's wall policy", () => {
  it("hands a 45-minute step its whole timeout when the host allows an hour", async () => {
    const h = harness({ current: policyOf(3_600_000) });
    const r = await h.runner.run(longGraph(3_600_000, 2_700_000));
    expect(r.kind, JSON.stringify(r)).toBe("finished");
    expect(h.executor.calls.map((c) => c.timeoutMs)).toEqual([2_700_000]);
  });

  it("with no wall policy port, the runner holds a graph to the 30-minute default", async () => {
    const h = harness(null);
    const r = await h.runner.run(longGraph(3_600_000, 2_700_000));
    expect(r).toMatchObject({ kind: "refused", code: "invalid_graph" });
    if (r.kind === "refused" && r.code === "invalid_graph") expect(r.refusals[0]).toEqual({ code: "limit", at: "$.limits.max_wall_ms", message: "must be within 1000..1800000; it is not clamped" });
    expect(h.executor.calls).toEqual([]);
  });

  it("a resume is held to the ceiling in force now: lowered, it refuses the stored graph as a limit and runs nothing", async () => {
    const policy = { current: policyOf(3_600_000) };
    const h = harness(policy);
    const first = await h.runner.run({ ...longGraph(3_600_000, 2_700_000), graph_id: "long1" });
    expect(first.kind).toBe("finished");
    policy.current = EdgWallPolicy.default;
    const lowered = await h.runner.resume("long1" as GraphId, "chunk" as StepId);
    expect(lowered).toMatchObject({ kind: "refused", code: "invalid_graph" });
    if (lowered.kind === "refused" && lowered.code === "invalid_graph") expect(lowered.refusals[0]).toEqual({ code: "limit", at: "$.limits.max_wall_ms", message: "must be within 1000..1800000; it is not clamped" });
    const read = h.runner.inspect("long1" as GraphId);
    expect(read.kind, "inspect is read-only: a lowered ceiling never hides a stored run").toBe("finished");
    expect(h.executor.calls).toHaveLength(1);
    policy.current = policyOf(3_600_000);
    const again = await h.runner.resume("long1" as GraphId, "chunk" as StepId);
    expect(again.kind, JSON.stringify(again)).toBe("finished");
    expect(h.executor.calls.map((c) => c.timeoutMs)).toEqual([2_700_000, 2_700_000]);
  });

  it("a stored spec that changed is still spec_changed, not a limit refusal, under a lowered ceiling", async () => {
    const policy = { current: policyOf(3_600_000) };
    const h = harness(policy);
    expect((await h.runner.run({ ...longGraph(3_600_000, 2_700_000), graph_id: "long2" })).kind).toBe("finished");
    h.store.write("long2" as GraphId, "spec", JSON.stringify({ ...longGraph(3_600_000, 2_600_000), graph_id: "long2" }));
    policy.current = EdgWallPolicy.default;
    expect(await h.runner.resume("long2" as GraphId, "chunk" as StepId)).toMatchObject({ kind: "refused", code: "spec_changed" });
  });
});

describe("a recorded snapshot is a record of what ran, not a new admission", () => {
  it("the daemon accepts a snapshot of a graph whose wall is over 30 minutes and within the absolute cap", () => {
    const rawSpec = { ...longGraph(3_600_000, 2_700_000), graph_id: "g" };
    const checked = validateGraph(rawSpec, EdgWallPolicy.absolute);
    if (!checked.ok) throw new Error("fixture spec refused");
    const graph: StoredEdgGraph = { graphId: "g", graphHash: checked.spec.graphHash, scope: { kind: "in_seat" }, rigId: null, ownerSession: null, workflowInstanceId: null,
      rootQitemId: null, specJson: JSON.stringify(rawSpec), status: { kind: "active" }, codeMode: null, createdAt: timeTextOf("t1"), updatedAt: timeTextOf("t1") };
    expect(validateEdgSnapshot({ graph, executions: [], certificates: [] })).toEqual({ ok: true });
    const over = { ...rawSpec, limits: { max_wall_ms: 14_400_001 } };
    expect(validateEdgSnapshot({ graph: { ...graph, specJson: JSON.stringify(over) }, executions: [], certificates: [] })).toEqual({ ok: false, reason: "spec_invalid" });
  });
});
