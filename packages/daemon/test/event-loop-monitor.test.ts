import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import {
  EventLoopMonitor,
  evaluateEventLoopHealthy,
  EVENT_LOOP_LAG_UNHEALTHY_MS,
  LAST_TICK_STALE_MS,
  type EventLoopProbe,
  type LoopDelaySample,
} from "../src/domain/event-loop-monitor.js";
import type { MonotonicClock } from "../src/domain/monotonic-clock.js";
import { instantOf } from "../src/domain/time-values.js";
import { createNodeEventLoopProbe } from "../src/adapters/node-event-loop-probe.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { scanImports } from "./helpers/fork-hexagonal-boundary.js";

function createFakeProbe(initial: { delay?: LoopDelaySample; utilization?: number } = {}) {
  let delay: LoopDelaySample = initial.delay ?? { meanMs: 0, p99Ms: 0 };
  let utilization = initial.utilization ?? 0;
  let starts = 0;
  let stops = 0;
  const probe: EventLoopProbe = {
    start() { starts += 1; },
    stop() { stops += 1; },
    readDelay() { return delay; },
    readUtilization() { return utilization; },
  };
  return {
    probe,
    setDelay(next: LoopDelaySample) { delay = next; },
    setUtilization(next: number) { utilization = next; },
    counts: () => ({ starts, stops }),
  };
}

function createFakeClock(initialMs = 1_000) {
  let now = initialMs;
  const clock: MonotonicClock = { nowMs: () => now };
  return {
    clock,
    set(next: number) { now = next; },
    advance(deltaMs: number) { now += deltaMs; },
  };
}

// OPR.0.4.3.21 — the named thresholds are PROVEN here (no magic numbers): the
// pure verdict is exercised at its exact boundaries, and the last-tick stall
// signal is proven deterministically against an injected clock.

describe("evaluateEventLoopHealthy — named thresholds proven at the boundary", () => {
  it("healthy when both lag and last-tick are strictly under threshold", () => {
    expect(
      evaluateEventLoopHealthy({
        lagMeanMs: EVENT_LOOP_LAG_UNHEALTHY_MS - 1,
        lastTickAgeMs: LAST_TICK_STALE_MS - 1,
      }),
    ).toBe(true);
  });

  it("unhealthy exactly AT the lag threshold", () => {
    expect(
      evaluateEventLoopHealthy({ lagMeanMs: EVENT_LOOP_LAG_UNHEALTHY_MS, lastTickAgeMs: 0 }),
    ).toBe(false);
  });

  it("unhealthy exactly AT the last-tick stale threshold", () => {
    expect(
      evaluateEventLoopHealthy({ lagMeanMs: 0, lastTickAgeMs: LAST_TICK_STALE_MS }),
    ).toBe(false);
  });
});

describe("EventLoopMonitor — domain boundary and in-memory fakes", () => {
  it("the domain monitor names no node:perf_hooks", () => {
    const monitorPath = path.resolve(import.meta.dirname, "../src/domain/event-loop-monitor.ts");
    const source = fs.readFileSync(monitorPath, "utf8");
    const { edges, unresolved } = scanImports("src/domain/event-loop-monitor.ts", source);
    expect(unresolved).toEqual([]);
    expect(edges.filter((e) => e.specifier === "node:perf_hooks" || e.specifier === "perf_hooks")).toEqual([]);
    expect(source).not.toMatch(/require\(\s*["'](?:node:)?perf_hooks["']\s*\)/);
  });

  it("drives lifecycle, lag verdict, utilization, and monotonic ticks purely through in-memory fakes", () => {
    const fakeProbe = createFakeProbe({ delay: { meanMs: 12.5, p99Ms: 42 }, utilization: 0.35 });
    const fakeMono = createFakeClock(500);
    let wall = 10_000;
    const ticks: [number, number][] = [];

    const monitor = new EventLoopMonitor({
      probe: fakeProbe.probe,
      monotonicClock: fakeMono.clock,
      clock: { now: () => instantOf(new Date(wall)) },
      autoStart: true,
      tickIntervalMs: 60_000,
      onTick: (at, previous) => ticks.push([at, previous]),
    });

    expect(fakeProbe.counts()).toEqual({ starts: 1, stops: 0 });
    monitor.start(); // idempotent
    expect(fakeProbe.counts()).toEqual({ starts: 1, stops: 0 });

    expect(monitor.snapshot()).toEqual({
      lagMeanMs: 12.5,
      lagP99Ms: 42,
      utilization: 0.35,
      lastTickAgeMs: 0,
      healthy: true,
    });

    // High mean delay flips healthy=false even with fresh ticks.
    fakeProbe.setDelay({ meanMs: EVENT_LOOP_LAG_UNHEALTHY_MS, p99Ms: 310 });
    fakeProbe.setUtilization(0.92);
    expect(monitor.snapshot()).toEqual({
      lagMeanMs: EVENT_LOOP_LAG_UNHEALTHY_MS,
      lagP99Ms: 310,
      utilization: 0.92,
      lastTickAgeMs: 0,
      healthy: false,
    });

    // Non-finite probe delay values normalize to 0.
    fakeProbe.setDelay({ meanMs: Number.NaN, p99Ms: Number.POSITIVE_INFINITY });
    expect(monitor.snapshot()).toMatchObject({ lagMeanMs: 0, lagP99Ms: 0, healthy: true });

    // Monotonic tick fan-out forwards (current, previous) from MonotonicClock.
    fakeMono.advance(250);
    wall += 250;
    monitor.recordTick();
    fakeMono.advance(750);
    wall += 750;
    monitor.recordTick();
    expect(ticks).toEqual([
      [750, 500],
      [1500, 750],
    ]);

    monitor.stop();
    monitor.stop(); // idempotent
    expect(fakeProbe.counts()).toEqual({ starts: 1, stops: 1 });
  });
});

describe("EventLoopMonitor — last-tick age grows while the loop does not tick", () => {
  it("reports rising last-tick age and flips healthy=false past the stale threshold", () => {
    let clock = 1_000;
    const fakeProbe = createFakeProbe();
    const fakeMono = createFakeClock(0);
    const monitor = new EventLoopMonitor({
      probe: fakeProbe.probe,
      monotonicClock: fakeMono.clock,
      clock: { now: () => instantOf(new Date(clock)) },
      autoStart: false,
    });
    monitor.recordTick(); // tick recorded at clock=1000

    // Just under the stale threshold: still healthy.
    clock = 1_000 + LAST_TICK_STALE_MS - 1;
    let snap = monitor.snapshot();
    expect(snap.lastTickAgeMs).toBe(LAST_TICK_STALE_MS - 1);
    expect(snap.healthy).toBe(true);

    // Loop stalled: the interval could not fire, so no recordTick — age reaches
    // the stale threshold and the verdict flips.
    clock = 1_000 + LAST_TICK_STALE_MS;
    snap = monitor.snapshot();
    expect(snap.lastTickAgeMs).toBe(LAST_TICK_STALE_MS);
    expect(snap.healthy).toBe(false);

    monitor.stop();
  });

  it("snapshot has a finite, non-negative shape even before the histogram warms up", () => {
    const monitor = new EventLoopMonitor({
      probe: createNodeEventLoopProbe(),
      monotonicClock: nodeMonotonicClock,
      clock: systemClock,
      autoStart: false,
    });
    const snap = monitor.snapshot();
    expect(Number.isFinite(snap.lagMeanMs)).toBe(true);
    expect(Number.isFinite(snap.lagP99Ms)).toBe(true);
    expect(snap.lastTickAgeMs).toBeGreaterThanOrEqual(0);
    expect(typeof snap.healthy).toBe("boolean");
    monitor.stop();
  });
});

describe("EventLoopMonitor — real histogram captures a synthetic block", () => {
  it("records measurable event-loop delay after a synchronous block", async () => {
    const monitor = new EventLoopMonitor({
      probe: createNodeEventLoopProbe(),
      monotonicClock: nodeMonotonicClock,
      clock: systemClock,
    });
    // Block the loop synchronously so the histogram's internal timer fires late.
    const until = Date.now() + 200;
    while (Date.now() < until) { /* busy-wait */ }
    // Let the delayed timer sample land in the histogram.
    await new Promise((r) => setTimeout(r, 30));
    const snap = monitor.snapshot();
    // Loose assertion (real timing is non-deterministic) — proves capture works.
    expect(snap.lagP99Ms).toBeGreaterThan(0);
    expect(snap.lagMeanMs).toBeGreaterThan(0);
    expect(snap.lagMeanMs).toBeLessThan(10_000);
    expect(snap.utilization).toBeGreaterThanOrEqual(0);
    expect(snap.utilization).toBeLessThanOrEqual(1);
    monitor.stop();
  });
});
