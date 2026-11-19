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

/** The machine's 1-minute load average and core count at one moment. */
export interface LoadReading { load1: number; cores: number }

/** The host's reading now. Tests of the scaling inject their own reading, never this one. */
export const hostLoad = (): LoadReading => ({ load1: os.loadavg()[0] ?? 0, cores: os.cpus().length });

/** The most a wait's bound stretches under load: a real hang still fails within 4x its bound. */
export const MAX_LOAD_SCALE = 4;

/** workspaces-o9o.174 part 3 (CoS ruling): load1/cores clamped to [1, 4]. At or below one runnable task per core the bound is unchanged. */
export function loadScale(reading: LoadReading): number {
  const ratio = reading.cores > 0 ? reading.load1 / reading.cores : 1;
  return Math.min(MAX_LOAD_SCALE, Math.max(1, Number.isFinite(ratio) ? ratio : 1));
}

/**
 * A test wait's bound, scaled by the load measured when the wait starts.
 *
 * workspaces-3u9: nominal, not structural. Its ES private field `#now` (the clock it reads) is the brand: a hand-made object of the same
 * shape is a type error (TS2741, "Property '#now' is missing"), and the class is exported as a type only, so nothing outside this
 * module can construct one: waitBound() is the only way to get a WaitBound (verify-qa, o9o.174 part 3 attempt 3: a hand-made one whose
 * expired() read a fixed deadline type-checked and passed the census).
 */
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

  constructor(startedAt: number, baseMs: number, reading: LoadReading, now: () => number) {
    this.startedAt = startedAt;
    this.baseMs = baseMs;
    this.reading = reading;
    this.scale = loadScale(reading);
    this.ms = Math.round(baseMs * this.scale);
    this.deadline = startedAt + this.ms;
    this.#now = now;
  }

  /** True once the clock reaches the deadline (at it counts: a loop that ran `while (now < deadline)` stops there, and a give-up that
   *  fired at `now > deadline` fires no later; verify-qa, part 3 round 1). */
  expired(): boolean {
    return this.#now() >= this.deadline;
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
  const bound = new WaitBound(startedAt, baseMs, read(), now);
  Object.freeze(bound);   // not `return Object.freeze(...)`: Readonly<WaitBound> drops the #now brand from the type
  return bound;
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
    throw new Error(`workspaces-c2q: a wait bound of ${baseMs} ms stretches to ${worst} ms under load (x${MAX_LOAD_SCALE}), past the`
      + ` ${test.timeout} ms timeout of its test "${test.name}": vitest would end the test before the wait could give up with its`
      + ` evidence. Give the test a timeout of at least ${worst} ms (its timeout x MAX_LOAD_SCALE).`);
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
  const evidence = `after ${now - bound.startedAt} ms (bound ${bound.baseMs} ms x ${bound.scale.toFixed(2)} = ${bound.ms} ms; `
    + `1-minute load ${bound.reading.load1.toFixed(2)} on ${bound.reading.cores} cores at the start, ${end.load1.toFixed(2)} at the end)`;
  return new Error(`${lead} ${evidence}${last === undefined ? "" : `; last: ${last}`}`);
}
