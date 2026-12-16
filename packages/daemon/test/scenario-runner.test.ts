import { describe, it, expect, vi, type Mock } from "vitest";
import { validateScenario } from "./helpers/scenario-schema.js";
import {
  runValidatedScenario,
  parseDuration,
  type ScenarioRunnerDeps,
} from "./helpers/scenario-runner.js";
import type { RunRecord } from "./helpers/scenario-run-record.js";
import { UnboundActionError } from "./helpers/scenario-real-deps.js";
import { must } from "./helpers/must.js";

// Slice 51-02 — the runner CORE (dumb executor). Parse+validate happens upstream;
// this runs a validated scenario's steps in order: actions via the injected
// runAction, `expect` via poll-until-match over the injected observe. On the first
// failed step it emits an expected-vs-last-observed DIFF, appends a FAIL run-record
// row, and stops. All-pass → PASS + a PASS row. Zero heuristics.

function clock(stepMs = 1000) {
  let t = 0;
  return () => (t += stepMs);
}

function makeDeps(over: Partial<ScenarioRunnerDeps> & { records?: RunRecord[] } = {}): ScenarioRunnerDeps & { records: RunRecord[]; runActionMock: Mock<ScenarioRunnerDeps["runAction"]> } {
  const records: RunRecord[] = over.records ?? [];
  const runActionMock = vi.fn<ScenarioRunnerDeps["runAction"]>(() => Promise.resolve({ code: 0, stdout: "", stderr: "" }));
  return {
    runAction: runActionMock,
    observe: vi.fn(() => Promise.resolve({})),
    now: clock(),
    sleep: () => Promise.resolve(),
    appendRecord: (r: RunRecord) => records.push(r),
    defaults: { withinMs: 1000, pollIntervalMs: 100 },
    ...over,
    records,
    runActionMock,
  };
}

const scenario = (steps: unknown[], name = "s") =>
  (validateScenario({ scenario: name, topology: "fixtures/t.yaml", steps }) as { ok: true; scenario: never }).scenario;

describe("parseDuration", () => {
  it("parses relative durations to ms", () => {
    expect(parseDuration("500ms")).toBe(500);
    expect(parseDuration("5s")).toBe(5000);
    expect(parseDuration("2m")).toBe(120000);
    expect(parseDuration("1h")).toBe(3600000);
    expect(parseDuration("1500")).toBe(1500); // bare = ms
  });
});

describe("runValidatedScenario", () => {
  it("runs actions in order and PASSes when every expect matches", async () => {
    const deps = makeDeps({
      observe: vi.fn(() => Promise.resolve({ state: "in-progress" })),
    });
    const sc = scenario([
      { up: {} },
      { send: { to: "a@r", text: "x" } },
      { expect: { surface: "queue", match: { state: "in-progress" } } },
      { down: {} },
    ]);
    const r = await runValidatedScenario(sc, deps);
    expect(r.verdict).toBe("PASS");
    // actions ran in order
    expect(deps.runActionMock.mock.calls.map((c) => c[0])).toEqual(["up", "send", "down"]);
    expect(deps.records.at(-1)?.verdict).toBe("PASS");
  });

  it("FAILs at the first expect that never matches, with a DIFF + an appended FAIL record", async () => {
    const deps = makeDeps({
      observe: vi.fn(() => Promise.resolve({ state: "pending" })),
      now: clock(600), // elapses the 1000ms default after ~2 polls
    });
    const sc = scenario([
      { up: {} },
      { expect: { surface: "queue", match: { state: "in-progress" } } },
      { down: {} },
    ]);
    const r = await runValidatedScenario(sc, deps);
    expect(r.verdict).toBe("FAIL");
    expect(r.failedStep).toBe(1);
    expect(r.diff).toContain("in-progress");
    expect(r.diff).toContain("pending");
    expect(r.observation).toEqual({ surface: "queue", value: { state: "pending" } });
    // stopped before `down`
    expect(deps.runActionMock.mock.calls.map((c) => c[0])).toEqual(["up"]);
    const rec = must(deps.records.at(-1));
    expect(rec.verdict).toBe("FAIL");
    expect(rec.failedStep).toBe(1);
    expect(rec.diff).toContain("pending");
    expect(rec).toEqual(r);
  });

  it("FAILs when an action returns a non-zero exit", async () => {
    const deps = makeDeps({
      runAction: vi.fn((verb: string) => Promise.resolve(verb === "send" ? { code: 1, stdout: "", stderr: "boom" } : { code: 0, stdout: "", stderr: "" })),
    });
    const sc = scenario([{ up: {} }, { send: { to: "a@r", text: "x" } }, { down: {} }]);
    const r = await runValidatedScenario(sc, deps);
    expect(r.verdict).toBe("FAIL");
    expect(r.failedStep).toBe(1);
    expect(r.diff).toContain("boom");
  });

  it("supports the contains mode over a string surface", async () => {
    const deps = makeDeps({ observe: vi.fn(() => Promise.resolve("...seat restored...")) });
    const sc = scenario([{ expect: { surface: "pane", seat: "a@r", contains: "restored" } }]);
    expect((await runValidatedScenario(sc, deps)).verdict).toBe("PASS");
    const deps2 = makeDeps({ observe: vi.fn(() => Promise.resolve("nothing")), now: clock(600) });
    expect((await runValidatedScenario(sc, deps2)).verdict).toBe("FAIL");
  });

  it("honors a per-expect within override", async () => {
    let polls = 0;
    const deps = makeDeps({
      observe: vi.fn(() => { polls++; return Promise.resolve({ state: "pending" }); }),
      now: clock(100),
    });
    const sc = scenario([{ expect: { surface: "queue", within: "250ms", match: { state: "x" } } }]);
    await runValidatedScenario(sc, deps);
    // 250ms bound at 100ms/tick => ~3 polls, far fewer than the 1000ms default
    expect(polls).toBeLessThanOrEqual(4);
  });
});

// workspaces-o9o.132 (CoS decision D1): host mode has no seed controller and binds no emit/mutate/policy/restore step. A scenario whose only
// unbound step is its seed runs its healthy leg and is HEALTHY_ONLY (never PASS); any other unbound step stops it as NOT_RUN, naming the
// step, the verb and why. Neither is an ERROR, and neither is counted as passed.
describe("unbound steps: HEALTHY_ONLY and NOT_RUN", () => {
  const unbound = (unboundVerb: string, reason: string) => vi.fn((verb: string) => {
    if (verb === unboundVerb) return Promise.reject(Object.assign(new UnboundActionError(verb), { reason }));
    return Promise.resolve({ code: 0, stdout: "", stderr: "" });
  });

  it("a scenario whose only unbound step is its seed is HEALTHY_ONLY: the healthy leg ran, the seed did not, and the steps after it still run", async () => {
    const runAction = unbound("seed_regression", "host mode has no seed controller; CI arms it");
    const deps = makeDeps({ runAction, observe: vi.fn(() => Promise.resolve({ ok: true })) });
    const r = await runValidatedScenario(scenario([
      { up: {} },
      { expect: { surface: "ps", match: { ok: true } } },
      { seed_regression: { class: "view-state-divergence" } },
      { down: {} },
    ]), deps);
    expect(r.verdict).toBe("HEALTHY_ONLY");
    expect(r).toMatchObject({ seedNotRun: { step: 2, class: "view-state-divergence", reason: "host mode has no seed controller; CI arms it" } });
    expect(runAction).toHaveBeenLastCalledWith("down", {}, undefined);
    expect(deps.records.map((x) => x.verdict)).toEqual(["HEALTHY_ONLY"]);
  });

  it("any other unbound step stops the scenario as NOT_RUN, naming the step, the verb and why; nothing after it runs", async () => {
    const runAction = unbound("mutate", "no binding at v1");
    const deps = makeDeps({ runAction });
    const r = await runValidatedScenario(scenario([
      { up: {} },
      { mutate: { op: "add_member", pod: "p", member: "d", runtime: "stub" } },
      { down: {} },
    ]), deps);
    expect(r.verdict).toBe("NOT_RUN");
    expect(r).toMatchObject({ notRun: { step: 1, verb: "mutate", reason: "no binding at v1" } });
    expect(runAction).toHaveBeenCalledTimes(2);
    expect(deps.records.map((x) => x.verdict)).toEqual(["NOT_RUN"]);
  });

  it("a healthy leg that fails before the seed is a FAIL, not HEALTHY_ONLY", async () => {
    const runAction = unbound("seed_regression", "host mode has no seed controller; CI arms it");
    const deps = makeDeps({ runAction, observe: vi.fn(() => Promise.resolve({ ok: false })) });
    const r = await runValidatedScenario(scenario([
      { up: {} },
      { expect: { surface: "ps", within: "1s", match: { ok: true } } },
      { seed_regression: { class: "c" } },
    ]), deps);
    expect(r.verdict).toBe("FAIL");
    expect(r.failedStep).toBe(1);
  });

  it("an error that is not an unbound step still propagates (no blanket catch)", async () => {
    const runAction = vi.fn(() => Promise.reject(new Error("boom")));
    await expect(runValidatedScenario(scenario([{ up: {} }]), makeDeps({ runAction }))).rejects.toThrow("boom");
  });
});
