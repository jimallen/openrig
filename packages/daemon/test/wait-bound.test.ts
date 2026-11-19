// workspaces-o9o.174 part 3 (CoS ruling): a test wait's bound scales with the machine's measured load, bound x clamp(load1/cores, 1, 4).
// An idle machine keeps today's bound; a real hang still fails within 4x; the timeout message prints the scale and both numbers.
// Every row injects the load reading (and the clock where it matters), never the real load.
import { beforeAll, describe, expect, it, TestRunner } from "vitest";
import { loadScale, MAX_LOAD_SCALE, waitBound, waitTimedOut, type LoadReading } from "./helpers/wait-timeout.js";

const reading = (load1: number, cores = 20) => (): LoadReading => ({ load1, cores });

describe("workspaces-o9o.174 part 3: a test wait's bound scales with the measured load", () => {
  it("the scale is load1/cores, clamped to [1, 4]", () => {
    expect(loadScale({ load1: 0.5, cores: 20 })).toBe(1);
    expect(loadScale({ load1: 20, cores: 20 })).toBe(1);
    expect(loadScale({ load1: 30, cores: 20 })).toBe(1.5);
    expect(loadScale({ load1: 61, cores: 20 })).toBe(3.05);
    expect(loadScale({ load1: 200, cores: 20 })).toBe(4);
    expect(loadScale({ load1: 5, cores: 0 })).toBe(1);   // no core count: no scaling, never a division by zero
  });

  it("an idle machine keeps the bound; a loaded one stretches it, up to 4x", () => {
    const now = () => 1_000;
    expect(waitBound(8000, reading(3), now)).toMatchObject({ baseMs: 8000, ms: 8000, scale: 1, deadline: 9_000 });
    expect(waitBound(8000, reading(43), now)).toMatchObject({ baseMs: 8000, ms: 17_200, scale: 2.15, deadline: 18_200 });
    expect(waitBound(8000, reading(400), now)).toMatchObject({ ms: 32_000, scale: 4, deadline: 33_000 });
  });

  it("expired() is true from the scaled deadline itself; attempts() scales a counted loop", () => {
    let t = 0;
    const bound = waitBound(100, reading(50), () => t);
    expect(bound.ms).toBe(250);
    t = 249; expect(bound.expired()).toBe(false);
    t = 250; expect(bound.expired()).toBe(true);   // equality: the old `while (Date.now() < deadline)` stopped here too
    expect(bound.attempts(400)).toBe(1000);
    expect(waitBound(100, reading(1), () => 0).attempts(400)).toBe(400);
    expect(waitBound(100, reading(21), () => 0).attempts(10)).toBe(11);   // 10 x 1.05 rounds up: a scaled budget never shrinks below n x scale
  });

  // workspaces-3u9 round 2 (verify-qa): a genuine instance's expired() cannot be shadowed. Object.assign(bound, { expired }) type-checks
  // with no cast, so the instance and its prototype are frozen, and the write throws (test modules are ES modules, so strict mode).
  it("a WaitBound is frozen: shadowing expired() on it, or on its prototype, throws and leaves it the bound", () => {
    let t = 0;
    const bound = waitBound(100, reading(1), () => t);
    expect(() => Object.assign(bound, { expired: () => true })).toThrow(TypeError);
    expect(() => Object.defineProperty(bound, "expired", { value: () => true })).toThrow(TypeError);
    expect(() => Object.assign(Object.getPrototypeOf(bound), { expired: () => true })).toThrow(TypeError);
    expect(() => Object.setPrototypeOf(bound, {})).toThrow(TypeError);
    expect(bound.expired()).toBe(false);
    t = 100; expect(bound.expired()).toBe(true);   // still the scaled deadline, read through the private clock
  });

  it("the timeout message keeps the lead and prints the waited time, both bounds, the scale and both numbers", () => {
    const bound = waitBound(20_000, reading(24.48), () => 0);
    const err = waitTimedOut("timed out waiting for the probe", bound, "0", { now: () => 30_500, read: reading(26.1) });
    expect(err.message).toBe("timed out waiting for the probe after 30500 ms (bound 20000 ms x 1.22 = 24480 ms; 1-minute load 24.48 on 20 "
      + "cores at the start, 26.10 at the end); last: 0");
  });
});

// workspaces-c2q: a bound its test's timeout cannot hold at the load ceiling is refused where it is made, so a slow wait under load
// gives up with its evidence instead of vitest ending the test first. The guard reads vitest's public TestRunner.getCurrentTest();
// the first row fails if a vitest upgrade changes what that reports.
describe("workspaces-c2q: a wait's test must outlast the wait at the load ceiling", () => {
  let inHook: unknown = "not run";
  beforeAll(() => { inHook = TestRunner.getCurrentTest(); });

  it("vitest reports the running test and its own timeout, the config's when it names none, and no test in a hook", async () => {
    expect(TestRunner.getCurrentTest()?.name).toBe("vitest reports the running test and its own timeout, the config's when it names none, and no test in a hook");
    expect(TestRunner.getCurrentTest()?.timeout).toBe(20_000);   // packages/daemon/vitest.config.ts testTimeout
    expect(await (async () => { await Promise.resolve(); return TestRunner.getCurrentTest()?.timeout; })()).toBe(20_000);   // through an awaited helper too, past an await
    expect(inHook).toBeUndefined();
  });

  it("an explicit timeout is the one reported", () => {
    expect(TestRunner.getCurrentTest()?.timeout).toBe(7_000);
  }, 7_000);

  it("a bound whose ceiling passes the test's timeout is refused with both numbers; one that fits exactly is made", () => {
    expect(() => waitBound(1_751)).toThrow(/^workspaces-c2q: a wait bound of 1751 ms stretches to 7004 ms under load \(x4\), past the 7000 ms timeout of its test "a bound whose ceiling/);
    expect(waitBound(7_000 / MAX_LOAD_SCALE).baseMs).toBe(1_750);
  }, 7_000);

  it("a test with no timeout (0: vitest never ends it, measured on 4.1.12) holds any bound", () => {
    expect(TestRunner.getCurrentTest()?.timeout).toBe(0);
    expect(waitBound(60_000).baseMs).toBe(60_000);
  }, 0);

  it("a bound with an injected clock is a test of the bound, not a wait, and is not checked", () => {
    expect(waitBound(60_000, reading(0), () => 0).ms).toBe(60_000);
  }, 7_000);
});
