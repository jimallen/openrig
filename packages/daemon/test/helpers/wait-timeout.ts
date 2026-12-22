// The shared bound for test waits (workspaces-o9o.174, 3u9, 0w6): waitBound() scales a wait's bound with the measured load, and
// waitTimedOut() is the error a wait gives up with, carrying that evidence. The daemon, tui, ui and cli tests all import this file.
//
// workspaces-c2q: waitBound() also refuses a bound that its test's vitest timeout cannot hold at the load ceiling (base x
// MAX_LOAD_SCALE), read through vitest's public TestRunner.getCurrentTest() (wait-bound.test.ts pins what it reports). Not
// checked, by design:
//   - a bound with an injected clock: a test of the bound itself, not a wait;
//   - a bound made in a hook (beforeAll, afterEach, ...): vitest reports no current test there, and hookTimeout is not read;
//   - a bound made in a fixture process or any code outside a vitest run: there is no test;
//   - a test with no timeout (0);
//   - the time a test spends before its wait starts, and several waits in one test adding up: the check is per wait.
import os from "node:os";
import { TestRunner } from "vitest";
import { must } from "./must.js";

/** The machine's 1-minute load average and core count at one moment. */
export interface LoadReading { load1: number; cores: number }

/** The host's reading now. Tests of the scaling inject their own reading, never this one. */
export const hostLoad = (): LoadReading => ({ load1: os.loadavg()[0] ?? 0, cores: os.cpus().length });

/** The most a wait's bound stretches under load: a real hang still fails within 4x its bound. */
export const MAX_LOAD_SCALE = 4;

/**
 * workspaces-w8uy: the absolute ceiling of a wait that SHOWS PROGRESS. A wait whose observed value keeps changing (bound.observe(value)) is not cut off at its
 * load-scaled bound, which is only a stall window re-armed on every change; slow progress still ends at this many times the bound the wait names, measured from the
 * start of the wait. A wait that observes no change keeps the load clamp above (its stall window is never re-armed, so it ends at the scaled bound as before).
 */
export const WAIT_CEILING_SCALE = 10;

/** The ceiling of a wait made inside a vitest test ends this much before the test's own timeout, so the wait gives up with its evidence instead of vitest ending the test with a bare "Test timed out". */
export const WAIT_CEILING_MARGIN_MS = 1_000;

/** The 1-minute OS load average EWMA time constant (60 s) and minimum elapsed window (5 s, matching the kernel sample tick) for rising-load inversion (workspaces-9bd48). */
export const LOAD1_EWMA_TAU_MS = 60_000;
export const LOAD1_EWMA_MIN_ELAPSED_MS = 5_000;

/** workspaces-o9o.174 part 3 (CoS ruling): load1/cores clamped to [1, 4]. At or below one runnable task per core the bound is unchanged. */
export function loadScale(reading: LoadReading): number {
  const ratio = reading.cores > 0 ? reading.load1 / reading.cores : 1;
  return Math.min(MAX_LOAD_SCALE, Math.max(1, Number.isFinite(ratio) ? ratio : 1));
}

/**
 * workspaces-9bd48: invert the 60 s EWMA of `os.loadavg()[0]` when load rises sharply during a wait (for example,
 * when a parallel suite starts right after a serial stage). Since L(t) = L0 * exp(-dt/tau) + R * (1 - exp(-dt/tau)),
 * a sudden jump to instantaneous load R leaves L(t) lagging far behind R for the first 20-40 s. Solving for
 * R = L1 + (L1 - L0) / (exp(dt/tau) - 1) recovers the real contention over [startedAt, now] without inflating flat or
 * falling load (L1 <= L0 returns `current`) and without amplifying sub-sample noise (dt < 5 s returns `current`).
 */
export function effectiveRisingLoad(start: LoadReading, current: LoadReading, elapsedMs: number): LoadReading {
  if (elapsedMs < LOAD1_EWMA_MIN_ELAPSED_MS || !(current.load1 > start.load1)) return current;
  const decay = Math.expm1(elapsedMs / LOAD1_EWMA_TAU_MS);
  if (!(decay > 0)) return current;
  const implied = current.load1 + (current.load1 - start.load1) / decay;
  return { load1: Number.isFinite(implied) ? implied : current.load1, cores: current.cores };
}

/**
 * A test wait's bound, scaled by the load measured when the wait starts.
 *
 * workspaces-3u9: nominal, not structural. Its ES private field `#now` (the clock it reads) is the brand: a hand-made object of the same
 * shape is a type error (TS2741, "Property '#now' is missing"), and the class is exported as a type only, so nothing outside this
 * module can construct one: waitBound() is the only way to get a WaitBound (verify-qa, o9o.174 part 3 attempt 3: a hand-made one whose
 * expired() read a fixed deadline type-checked and passed the census).
 */
interface WaitProgress {
  /** Reads the load again when the stall window looks over (the scale taken at the start is a floor, not the answer: the load can rise during a wait). */
  read: () => LoadReading;
  /** The stall window now: baseMs x the largest load scale seen; never shrinks. */
  windowMs: number;
  lastChangeAt: number;
  lastValue: string | undefined;
  changes: number;
}
const progress: WeakMap<object, WaitProgress> = new WeakMap();

class WaitBound {
  readonly startedAt: number;
  /** The bound the wait names, in ms. */
  readonly baseMs: number;
  /** baseMs x scale: how long the wait actually allows. */
  readonly ms: number;
  readonly scale: number;
  /** The load reading the scale came from. */
  readonly reading: LoadReading;
  /** startedAt + ms. */
  readonly deadline: number;
  /** The clock expired() reads; private, so it is also the brand that makes the type nominal. */
  readonly #now: () => number;
  /** The absolute ceiling: startedAt + min(baseMs x WAIT_CEILING_SCALE, the test's timeout less WAIT_CEILING_MARGIN_MS), and never before the scaled bound. */
  readonly ceiling: number;

  constructor(startedAt: number, baseMs: number, reading: LoadReading, now: () => number, read: () => LoadReading = () => reading, testBudgetMs: number = Infinity) {
    this.startedAt = startedAt;
    this.baseMs = baseMs;
    this.reading = reading;
    this.scale = loadScale(reading);
    this.ms = Math.round(baseMs * this.scale);
    this.deadline = startedAt + this.ms;
    this.#now = now;
    // The wait's moving parts are kept beside the bound, not in private fields on it: `#now` stays the one brand a hand-made bound lacks (wait-timeout-census.test.ts).
    progress.set(this, { read, windowMs: this.ms, lastChangeAt: startedAt, lastValue: undefined, changes: 0 });
    // Never below the load-scaled bound itself (a wait without progress ends there, as before), never past what the test around the wait can hold.
    this.ceiling = startedAt + Math.max(this.ms, Math.min(baseMs * WAIT_CEILING_SCALE, testBudgetMs));
  }

  /**
   * The value the wait is watching, as the wait read it this time. A value that differs from the last one observed is progress: the stall window starts again from now.
   * The first value observed is the baseline and re-arms nothing. A wait that never calls this keeps its scaled bound from the start, exactly as before.
   */
  observe(value: unknown): void {
    const p = must(progress.get(this));
    const maybeString = (v: string | undefined): string | undefined => v;
    const key = typeof value === "string" ? value : (maybeString(JSON.stringify(value)) ?? String(value));
    if (p.lastValue === undefined) { p.lastValue = key; return; }
    if (key !== p.lastValue) {
      p.lastValue = key;
      p.lastChangeAt = this.#now();
      p.changes++;
    }
  }

  /** How many changes of the observed value the wait has seen (0: it has no progress signal, or none was made). */
  changes(): number { return must(progress.get(this)).changes; }

  /** When the wait last saw its value change (its start when it has not). */
  lastChangeAt(): number { return must(progress.get(this)).lastChangeAt; }

  /** Which rule ended the wait, once expired(): "ceiling" (progress too slow to finish by the absolute ceiling), "stall" (progress had been seen, then none for a whole window), or "clamp" (no progress signal: the load-scaled bound). */
  rule(): "ceiling" | "stall" | "clamp" {
    const changes = must(progress.get(this)).changes;
    if (this.#now() >= this.ceiling && changes > 0) return "ceiling";
    return changes > 0 ? "stall" : "clamp";
  }

  /** True once the clock reaches the deadline (at it counts: a loop that ran `while (now < deadline)` stops there, and a give-up that
   *  fired at `now > deadline` fires no later; verify-qa, part 3 round 1). */
  expired(): boolean {
    const now = this.#now();
    const p = must(progress.get(this));
    if (now >= this.ceiling) return true;
    if (now < p.lastChangeAt + p.windowMs) return false;
    // The window looks over. The load may have risen since the scale was taken: read it again, invert the 60 s EWMA lag
    // when load is climbing over >= 5 s (workspaces-9bd48), and stretch the window to it (never shrink it, never past the clamp).
    const rescaled = Math.round(this.baseMs * loadScale(effectiveRisingLoad(this.reading, p.read(), now - this.startedAt)));
    if (rescaled > p.windowMs) p.windowMs = rescaled;
    return now >= p.lastChangeAt + p.windowMs;
  }

  /** A counted poll loop's attempt budget, scaled the same way: ceil(n x scale). */
  attempts(n: number): number {
    return Math.ceil(n * this.scale);
  }
}
// workspaces-3u9 round 2 (verify-qa): frozen, with its prototype, so a genuine instance's expired() cannot be shadowed
// (`Object.assign(bound, { expired })` type-checks without a cast; on a frozen object it throws).
Object.freeze(WaitBound.prototype);
export type { WaitBound };

/**
 * workspaces-o9o.174 part 3: the bound for a test wait that names `baseMs`. Under full-suite load (1-minute load 24 to 74 on 20 cores,
 * measured in failing gates whose tests each passed alone) a fixed bound fails waits that were only slow; the bound stretches by
 * clamp(load1/cores, 1, 4). An idle machine keeps the bound it names; a real hang still fails within 4x.
 */
export function waitBound(baseMs: number, read: () => LoadReading = hostLoad, now: () => number = Date.now): WaitBound {
  if (now === Date.now) coveredByItsTest(baseMs);
  const startedAt = now();
  const bound = new WaitBound(startedAt, baseMs, read(), now, read, now === Date.now ? testBudgetMs() : Infinity);
  Object.freeze(bound);   // not `return Object.freeze(...)`: Readonly<WaitBound> drops the #now brand from the type
  return bound;
}

/** What the test running a wait can give it: its timeout less the margin; unlimited outside a test, in a hook or when the test has no timeout. */
function testBudgetMs(): number {
  const test = TestRunner.getCurrentTest();
  return test && test.timeout > 0 ? test.timeout - WAIT_CEILING_MARGIN_MS : Infinity;
}

/**
 * workspaces-c2q: a wait's bound stretches up to MAX_LOAD_SCALE x under load, so the test holding it needs a vitest timeout at least
 * that long, or vitest ends the test first with a bare "Test timed out" and the wait never throws its evidence (o9o.174 scaled the
 * bounds and no test timeout). Checked where the bound is made, against the timeout of the test running it (vitest's effective one:
 * its own, else the config's testTimeout, else vitest's default), on the worst case and not the measured load, so the answer is the
 * same on an idle machine and a loaded one. Setup the test spends before the wait is not modelled. Not checked: a bound with an
 * injected clock (a test of the bound itself, not a wait), one made outside a test (a hook, a fixture process), or a test with no
 * timeout (0).
 */
function coveredByItsTest(baseMs: number): void {
  const test = TestRunner.getCurrentTest();
  if (!test || !(test.timeout > 0)) return;
  const worst = baseMs * MAX_LOAD_SCALE;
  if (worst > test.timeout) {
    throw new Error(`workspaces-c2q: a wait bound of ${String(baseMs)} ms stretches to ${String(worst)} ms under load (x${String(MAX_LOAD_SCALE)}), past the`
      + ` ${String(test.timeout)} ms timeout of its test "${test.name}": vitest would end the test before the wait could give up with its`
      + ` evidence. Give the test a timeout of at least ${String(worst)} ms (its timeout x MAX_LOAD_SCALE).`);
  }
}

/**
 * workspaces-o9o.174: the error a test wait throws when it gives up. `lead` is the wait's own text, kept byte for byte; appended are how
 * long it waited, the bound it named, the scale it ran under and the load reading on both sides of the wait, so a timeout in a loaded
 * gate carries its own evidence of whether load caused it. `last`, when given, is the value the wait saw last.
 */
export function waitTimedOut(
  lead: string, bound: WaitBound, last?: string,
  at: { now?: () => number; read?: () => LoadReading } = {},
): Error {
  const now = (at.now ?? Date.now)();
  const end = (at.read ?? hostLoad)();
  const progressEvidence = bound.changes() > 0
    ? `; ${bound.rule()} rule: ${String(bound.changes())} change(s) of the observed value, the last ${String(now - bound.lastChangeAt())} ms before the end, absolute ceiling ${String(bound.ceiling - bound.startedAt)} ms after the start`
    : "";
  const windowMs = must(progress.get(bound)).windowMs;
  const effective = windowMs > bound.ms
    ? `; effective bound ${String(bound.baseMs)} ms x ${(windowMs / bound.baseMs).toFixed(2)} = ${String(windowMs)} ms`
    : "";
  const evidence = `after ${String(now - bound.startedAt)} ms (bound ${String(bound.baseMs)} ms x ${bound.scale.toFixed(2)} = ${String(bound.ms)} ms${effective}; `
    + `1-minute load ${bound.reading.load1.toFixed(2)} on ${String(bound.reading.cores)} cores at the start, ${end.load1.toFixed(2)} at the end)${progressEvidence}`;
  return new Error(`${lead} ${evidence}${last === undefined ? "" : `; last: ${last}`}`);
}

/**
 * workspaces-8or4: the vitest timeout of a census that scans the tree. A census file's cost is its measured CPU run alone (not wall: wall follows the load of the day).
 * Measured at 85f6809fd (2026-12-09, 20 cores): in a 41-file run at load 30-43 the same tests took 4-7x their lone wall time, and the first factor tried (MAX_LOAD_SCALE, 4)
 * left four files timing out, so the factor is CENSUS_LOAD_FACTOR, 10 (exec-cos, 2026-12-09), rounded up to 5 s and never under the 20 s default. The file declares it at the
 * top with vi.setConfig({ testTimeout: censusTimeout(<measured CPU ms>) }), records the measurement beside it, and a test that sets its own timeout keeps it. Cost per
 * file, measured alone: .workspaces/build-impl/evidence/8or4/table.md. A measurement, not a pin: when a census grows, re-measure and change the number in that file.
 * A hang in such a file now costs up to its timeout per hung test (the largest is 555 s).
 */
export const CENSUS_LOAD_FACTOR = 10;
export function censusTimeout(cleanCpuMs: number): number {
  return Math.max(20_000, Math.ceil((cleanCpuMs * CENSUS_LOAD_FACTOR) / 5_000) * 5_000);
}
