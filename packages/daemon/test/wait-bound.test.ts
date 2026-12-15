// workspaces-o9o.174 part 3 (CoS ruling): a test wait's bound scales with the machine's measured load, bound x clamp(load1/cores, 1, 4).
// An idle machine keeps today's bound; a real hang still fails within 4x; the timeout message prints the scale and both numbers.
// Every row injects the load reading (and the clock where it matters), never the real load.
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it, TestRunner } from "vitest";
import { effectiveRisingLoad, loadScale, MAX_LOAD_SCALE, WAIT_CEILING_MARGIN_MS, WAIT_CEILING_SCALE, waitBound, waitTimedOut, type LoadReading } from "./helpers/wait-timeout.js";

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
    expect(() => { Object.assign(Object.getPrototypeOf(bound) as object, { expired: () => true }); }).toThrow(TypeError);
    expect(() => { Object.setPrototypeOf(bound, {}); }).toThrow(TypeError);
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

// workspaces-w8uy (CoS 13:01Z): a wait that SHOWS PROGRESS is not cut off at its load-scaled bound. The bound is a stall window: "no change of the observed value for
// that long", re-armed on every change, with an absolute ceiling (WAIT_CEILING_SCALE x the bound, and never past the test's own timeout less WAIT_CEILING_MARGIN_MS) so slow
// progress cannot run forever. A wait that observes nothing keeps the load clamp exactly. The load is read again when the window looks over, so a load that rose during
// the wait stretches it (never past the clamp; a fall cannot shrink it: the window is only read once it is over, and then the wait ends). Every row injects the clock and the load reading.
describe("workspaces-w8uy: the stall rule and the absolute ceiling", () => {
  it("a changing value re-arms the window: a wait that outlives its scaled bound several times over is not expired while progress continues", () => {
    let t = 0;
    const bound = waitBound(100, reading(1), () => t);      // window 100 ms, ceiling 1000 ms
    bound.observe("a");                                      // the baseline
    for (const [at, value] of [[60, "b"], [120, "c"], [180, "d"], [240, "e"]] as const) {
      t = at; bound.observe(value);
      expect(bound.expired(), `at ${String(at)} ms, after a change`).toBe(false);
    }
    t = 339; expect(bound.expired()).toBe(false);            // 99 ms after the last change at 240
    t = 340; expect(bound.expired()).toBe(true);             // a whole window with no change: the stall rule
    expect(bound.rule()).toBe("stall");
    expect(bound.changes()).toBe(4);
  });

  it("a value that does not change re-arms nothing: the first value is the baseline, the same value again is no progress", () => {
    let t = 0;
    const bound = waitBound(100, reading(1), () => t);
    bound.observe("a");
    t = 60; bound.observe("a");
    t = 99; bound.observe("a");
    expect(bound.expired()).toBe(false);
    t = 100; expect(bound.expired()).toBe(true);             // the original deadline
    expect(bound.rule()).toBe("clamp");
    expect(bound.changes()).toBe(0);
  });

  it("a wait that never observes keeps the load-scaled bound exactly (the clamp)", () => {
    let t = 0;
    const bound = waitBound(100, reading(50), () => t);      // x2.5
    t = 249; expect(bound.expired()).toBe(false);
    t = 250; expect(bound.expired()).toBe(true);
    expect(bound.rule()).toBe("clamp");
  });

  it("slow progress ends at the absolute ceiling: WAIT_CEILING_SCALE x the bound the wait names", () => {
    let t = 0;
    const bound = waitBound(100, reading(1), () => t);
    expect(bound.ceiling - bound.startedAt).toBe(100 * WAIT_CEILING_SCALE);
    bound.observe(0);
    let n = 1;
    for (t = 50; t < 1000; t += 50) { bound.observe(n++); expect(bound.expired(), `at ${String(t)} ms`).toBe(false); }   // a change every 50 ms, forever
    t = 999; expect(bound.expired()).toBe(false);
    t = 1000; expect(bound.expired()).toBe(true);
    expect(bound.rule()).toBe("ceiling");
  });

  it("the ceiling is never before the load-scaled bound, and never past the test's timeout less the margin", () => {
    // Direct construction is not possible (nominal type): the budget comes from the running test through waitBound(), which reads vitest; the row below pins the arithmetic
    // through a bound made here under a test timeout of 7000 ms.
    const small = waitBound(400, reading(1));                // real clock: made inside this test, whose timeout is 7000 ms
    expect(small.ceiling - small.startedAt).toBe(4_000);     // min(400 x 10, 7000 - 1000) = 4000: the scale is the limit
    const large = waitBound(1_500, reading(1));              // base 1500 (x4 = 6000 fits the test)
    expect(large.ceiling - large.startedAt).toBe(7_000 - WAIT_CEILING_MARGIN_MS);   // min(15000, 6000) = 6000: the test's timeout is the limit
    const slow = waitBound(1_700, reading(80));              // x4 = 6800 scaled bound, above the 6000 budget: the ceiling is never before the scaled bound
    expect(slow.ceiling - slow.startedAt).toBe(6_800);
  }, 7_000);

  it("the load is read again when the window looks over: a load that rose during the wait stretches it, never past the clamp", () => {
    let t = 0;
    let load = 20;                                           // x1 at the start
    const bound = waitBound(100, () => ({ load1: load, cores: 20 }), () => t);
    t = 100; load = 50;                                      // the window looks over; the load is 2.5 x cores now
    expect(bound.expired()).toBe(false);                     // stretched to 250 ms
    t = 249; expect(bound.expired()).toBe(false);
    t = 250; expect(bound.expired()).toBe(true);
    // never past the clamp
    let t3 = 0; let load3 = 20;
    const b3 = waitBound(100, () => ({ load1: load3, cores: 20 }), () => t3);
    t3 = 100; load3 = 4000; expect(b3.expired()).toBe(false);
    t3 = 399; expect(b3.expired()).toBe(false);
    t3 = 400; expect(b3.expired()).toBe(true);               // 100 x MAX_LOAD_SCALE
  });

  it("reports the effective bound after rising load stretches the wait", () => {
    let t = 0;
    let load = 20;
    const bound = waitBound(100, () => ({ load1: load, cores: 20 }), () => t);
    t = 100; load = 50;
    expect(bound.expired()).toBe(false);
    t = 250;
    expect(bound.expired()).toBe(true);
    expect(waitTimedOut("wait ended", bound, undefined, { now: () => t, read: () => ({ load1: load, cores: 20 }) }).message)
      .toContain("effective bound 100 ms x 2.50 = 250 ms");
  });

  it("reports the fourfold effective bound even if load later falls", () => {
    let t = 0;
    let load = 29.42;
    const bound = waitBound(600_000, () => ({ load1: load, cores: 20 }), () => t);
    expect(bound.ms).toBe(882_600);
    t = 882_600; load = 80;
    expect(bound.expired()).toBe(false);
    t = 2_400_000; load = 31.53;
    expect(bound.expired()).toBe(true);
    expect(waitTimedOut("wait ended", bound, undefined, { now: () => t, read: () => ({ load1: load, cores: 20 }) }).message)
      .toContain("effective bound 600000 ms x 4.00 = 2400000 ms");
  });

  it("the timeout message names the rule, the changes seen, the time since the last change and the ceiling when progress was observed, and stays as before when it was not", () => {
    let t = 0;
    const noProgress = waitBound(20_000, reading(24.48), () => t);
    expect(waitTimedOut("timed out waiting for the probe", noProgress, "0", { now: () => 30_500, read: reading(26.1) }))
      .toHaveProperty("message", "timed out waiting for the probe after 30500 ms (bound 20000 ms x 1.22 = 24480 ms; 1-minute load 24.48 on 20 cores at the start, 26.10 at the end); last: 0");
    const bound = waitBound(100, reading(1), () => t);
    bound.observe("a"); t = 30; bound.observe("b"); t = 60; bound.observe("c");
    expect(waitTimedOut("timed out waiting for the probe", bound, "c", { now: () => 160, read: reading(1) }).message)
      .toBe("timed out waiting for the probe after 160 ms (bound 100 ms x 1.00 = 100 ms; 1-minute load 1.00 on 20 cores at the start, 1.00 at the end); stall rule: 2 change(s) of the observed value, the last 100 ms before the end, absolute ceiling 1000 ms after the start; last: c");
  });
});

// workspaces-9bd48: os.loadavg()[0] is a 60 s EWMA, so a sudden parallel-wave jump from a serial-stage trough lags behind
// instantaneous contention for 20-40 s. Inverting the EWMA when load rises over >= 5 s recovers the true contention without
// inflating idle/steady/falling load or exceeding MAX_LOAD_SCALE.
describe("workspaces-9bd48: rising-load EWMA lag compensation and delivery-daemon boot progress", () => {
  it.each([
    ["9.7 -> 24.0 at 24 s (implied ~53.1)", 9.7, 24.0, 24_000, 53_075],
    ["13.0 -> 26.0 at 26 s (implied ~50.0)", 13.0, 26.0, 26_000, 49_968],
    ["17.0 -> 33.0 at 33 s (implied ~54.8)", 17.0, 33.0, 33_000, 54_821],
  ] as const)("stretches a 20 s wait when load surges mid-wait: %s", (_label, startLoad, endLoad, atMs, expectedWindowMs) => {
    let t = 0;
    let load: number = startLoad;
    const bound = waitBound(20_000, () => ({ load1: load, cores: 20 }), () => t);
    t = atMs;
    load = endLoad;
    expect(bound.expired()).toBe(false);
    t = expectedWindowMs - 1;
    expect(bound.expired()).toBe(false);
    t = expectedWindowMs;
    expect(bound.expired()).toBe(true);
  });

  it("never inflates steady, falling, or sub-5s waits, and never exceeds MAX_LOAD_SCALE", () => {
    // Steady or falling load over >= 5 s returns current unchanged
    expect(effectiveRisingLoad({ load1: 20, cores: 20 }, { load1: 20, cores: 20 }, 24_000)).toEqual({ load1: 20, cores: 20 });
    expect(effectiveRisingLoad({ load1: 40, cores: 20 }, { load1: 25, cores: 20 }, 24_000)).toEqual({ load1: 25, cores: 20 });
    // Sub-5s waits ignore EWMA derivative noise
    expect(effectiveRisingLoad({ load1: 10, cores: 20 }, { load1: 30, cores: 20 }, 4_999)).toEqual({ load1: 30, cores: 20 });
    // Extreme surge still clamps strictly at MAX_LOAD_SCALE (4x)
    let t = 0;
    let load = 1;
    const clamped = waitBound(20_000, () => ({ load1: load, cores: 20 }), () => t);
    t = 20_000;
    load = 60;
    expect(clamped.expired()).toBe(false);
    t = 20_000 * MAX_LOAD_SCALE - 1;
    expect(clamped.expired()).toBe(false);
    t = 20_000 * MAX_LOAD_SCALE;
    expect(clamped.expired()).toBe(true);
  });

  it("delivery-daemon records starting progress before createDaemon so hopSaw observes boot progress", () => {
    const source = readFileSync(new URL("./helpers/delivery-daemon.ts", import.meta.url), "utf8");
    const code = source.split("\n").filter((line) => !/^\s*\/\//.test(line)).join("\n");
    const startingIdx = code.indexOf('note("starting")');
    const createIdx = code.indexOf("createDaemon(");
    const bootedIdx = code.indexOf('note("booted")');
    expect(startingIdx).toBeGreaterThan(0);
    expect(startingIdx).toBeLessThan(createIdx);
    expect(createIdx).toBeLessThan(bootedIdx);
  });
});
