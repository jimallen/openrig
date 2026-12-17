/**
 * Slice 51-02 (L2 test-system) — the runner CORE (dumb executor).
 *
 * Executes a VALIDATED scenario's steps in order: action verbs via the injected
 * `runAction` (a shipped `rig` write/lifecycle call), `expect` via poll-until-match
 * over the injected `observe` (a shipped surface read). On the first failed step it
 * emits an expected-vs-last-observed DIFF, appends a FAIL run-record row, and stops.
 * All steps pass → PASS + a PASS row. Zero judgment, zero heuristics — determinism
 * judges everything observable (agent judgment is L3, never here).
 *
 * Dependencies are injected so the orchestration is unit-testable without a live
 * daemon; the real wiring supplies runRig/readSurface + the scenario-local clock.
 */

import type { ExpectSurface, ValidatedScenario } from "./scenario-schema.js";
import { structuralSubsetMatch, containsMatch, pollUntilMatch } from "./scenario-expect.js";
import type { RunRecord } from "./scenario-run-record.js";
import { buildDeclarativeNormalizer, isEqualsMapping } from "./scenario-normalizer.js";
import { must } from "./must.js";

export interface ActionResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ScenarioRunnerDeps {
  /** Run an action verb (up/down/send/restart/restore/emit/mutate/policy/seed_regression/daemon). */
  runAction: (verb: string, payload: unknown, seat?: string) => Promise<ActionResult>;
  /** Read a shipped surface for an `expect`. */
  /** `since` (workspaces-o9o.172): the runner clock when the expect began, so a reader can say whether what it read was confirmed during
   *  this step (the tui_view reader's confirmedDuringStep). */
  observe: (
    surface: ExpectSurface,
    opts: {
      seat?: string | undefined;
      since?: number;
      view?: string | undefined;
      instance?: string | undefined;
      graphId?: string | undefined;
    },
  ) => Promise<unknown>;
  /** Injected monotonic clock (ms) for the poll bound. */
  now: () => number;
  /** Injected sleep between polls. */
  sleep: (ms: number) => Promise<void>;
  /** Optional run-record sink (append-only ledger). */
  appendRecord?: ((rec: RunRecord) => void) | undefined;
  /** The single default within/poll pair (overridable per-expect). */
  defaults: { withinMs: number; pollIntervalMs: number };
  /**
   * Declarative cross-surface normalizer for the `equals` mode (its final shape
   * rides 51-03 shaping; v1 accepts the interface). Given a surface + its observed
   * value, return the normalized comparison form.
   */
  normalizer?: ((surface: ExpectSurface, value: unknown) => unknown) | undefined;
}

/**
 * Thrown by an adapter when an action verb has no runtime binding in this mode (FLAG-1-style floor: never fabricate a call). The runner
 * turns it into a verdict (workspaces-o9o.132, CoS decision D1): an unbound `seed_regression` makes the scenario HEALTHY_ONLY (its healthy
 * leg ran; the seeded leg did not), any other unbound verb makes it NOT_RUN. Neither is a PASS.
 */
export class UnboundActionError extends Error {
  readonly verb: string;
  readonly reason: string;
  constructor(verb: string, reason = "no binding at v1") {
    super(`action verb "${verb}" is UNBOUND here: ${reason}. The runner reports the scenario NOT RUN (or HEALTHY-ONLY for a seed step) rather than fabricating a call.`);
    this.name = "UnboundActionError";
    this.verb = verb;
    this.reason = reason;
  }
}

/** PASS: every step ran and held. HEALTHY_ONLY: every step but an unbound seed ran and held. NOT_RUN: an unbound step stopped it. */
export type ScenarioVerdict = "PASS" | "FAIL" | "HEALTHY_ONLY" | "NOT_RUN";

export interface RunScenarioResult {
  scenario: string;
  verdict: ScenarioVerdict;
  /** 0-based index of the failing step (FAIL only). */
  failedStep?: number;
  diff?: string;
  observation?: RunRecord["observation"];
  /** HEALTHY_ONLY: the seed step that did not run, its class and why. */
  seedNotRun?: { step: number; class: string; reason: string };
  /** NOT_RUN: what stopped the scenario (a step index, or null for a scenario-level precondition such as an env fixture) and why. */
  notRun?: { step: number | null; verb: string; reason: string };
}

const DURATION_RE = /^(\d+)(ms|s|m|h)?$/;

/** Parse a relative poll duration to milliseconds. Bare number = ms. */
export function parseDuration(d: string): number {
  const m = DURATION_RE.exec(d);
  if (!m) throw new Error(`invalid duration: ${JSON.stringify(d)}`);
  const n = Number(m[1]);
  switch (m[2] ?? "ms") {
    case "ms": return n;
    case "s": return n * 1000;
    case "m": return n * 60_000;
    default: return n * 3_600_000; // h
  }
}

/** Run a validated scenario's steps. Returns PASS/FAIL and appends a run-record. */
export async function runValidatedScenario(
  scenario: ValidatedScenario,
  deps: ScenarioRunnerDeps,
): Promise<RunScenarioResult> {
  let seedNotRun: RunScenarioResult["seedNotRun"];
  for (let i = 0; i < scenario.steps.length; i++) {
    const step = must(scenario.steps[i]);
    const verb = must(Object.keys(step)[0]);
    const value = step[verb];

    if (verb === "expect") {
      const failure = await runExpect(value as Record<string, unknown>, deps);
      if (failure !== null) return fail(scenario.scenario, i, failure.diff, deps, failure.observation);
      continue;
    }

    // Action verb.
    const seat = typeof value === "string" ? value : (value as { seat?: string } | null)?.seat;
    let res: ActionResult;
    try {
      res = await deps.runAction(verb, value, seat);
    } catch (error) {
      if (!(error instanceof UnboundActionError)) throw error;
      if (verb === "seed_regression") {
        const regressionClass = (value as { class?: unknown } | null)?.class;
        seedNotRun = { step: i, class: typeof regressionClass === "string" ? regressionClass : "", reason: error.reason };
        continue;
      }
      return notRunResult(scenario.scenario, { step: i, verb, reason: error.reason }, deps);
    }
    // workspaces-o9o.29: `up: { fails: { contains } }` and workspaces-q0ygw.3.6 `expect_fail: { contains }` expect non-zero exit with text.
    const expectedFailure = verb === "up" ? upFailureExpected(value) : actionFailureExpected(value);
    if (expectedFailure !== null) {
      const output = [res.stdout, res.stderr].filter(Boolean).join("\n");
      if (res.code === 0) {
        return fail(scenario.scenario, i, `action \`${verb}\` was expected to fail and exited 0: ${output}`, deps);
      }
      if (!output.includes(expectedFailure)) {
        return fail(scenario.scenario, i, `action \`${verb}\` failed (exit ${String(res.code)}) as expected, but its output does not contain ${JSON.stringify(expectedFailure)}: ${output}`, deps);
      }
      continue;
    }
    if (res.code !== 0) {
      return fail(scenario.scenario, i, `action \`${verb}\` failed (exit ${String(res.code)}): ${res.stderr || res.stdout}`, deps);
    }
  }

  if (seedNotRun) {
    deps.appendRecord?.({ scenario: scenario.scenario, verdict: "HEALTHY_ONLY", seedNotRun });
    return { scenario: scenario.scenario, verdict: "HEALTHY_ONLY", seedNotRun };
  }
  const rec: RunRecord = { scenario: scenario.scenario, verdict: "PASS" };
  deps.appendRecord?.(rec);
  return { scenario: scenario.scenario, verdict: "PASS" };
}

/** A NOT_RUN result and its run-record row (workspaces-o9o.132). */
export function notRunResult(
  scenario: string,
  notRun: NonNullable<RunScenarioResult["notRun"]>,
  deps: Pick<ScenarioRunnerDeps, "appendRecord">,
): RunScenarioResult {
  deps.appendRecord?.({ scenario, verdict: "NOT_RUN", notRun });
  return { scenario, verdict: "NOT_RUN", notRun };
}

/** The text an `up` expected to fail must report (`up: { fails: { contains } }`), or null when it is expected to succeed. */
function upFailureExpected(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const fails = (value as { fails?: unknown }).fails;
  if (typeof fails !== "object" || fails === null) return null;
  const contains = (fails as { contains?: unknown }).contains;
  return typeof contains === "string" ? contains : null;
}

function actionFailureExpected(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const ef = (value as { expect_fail?: unknown }).expect_fail;
  if (typeof ef !== "object" || ef === null) return null;
  const contains = (ef as { contains?: unknown }).contains;
  return typeof contains === "string" ? contains : null;
}

/** Execute one `expect`, retaining the actual failed read alongside its DIFF. */
async function runExpect(
  exp: Record<string, unknown>,
  deps: ScenarioRunnerDeps,
): Promise<{ diff: string; observation?: RunRecord["observation"] } | null> {
  const surface = exp["surface"] as ExpectSurface;
  const seat = exp["seat"] as string | undefined;
  const withinMs = typeof exp["within"] === "string" || typeof exp["within"] === "number" ? parseDuration(String(exp["within"])) : deps.defaults.withinMs;
  const pollIntervalMs = deps.defaults.pollIntervalMs;
  // workspaces-o9o.172: when this expect began, handed to every read it makes.
  const since = deps.now();

  // `equals` compares MULTIPLE surfaces after normalization — a distinct shape.
  if ("equals" in exp) {
    const diff = await runEqualsExpect(exp["equals"], { withinMs, pollIntervalMs, since }, deps);
    return diff === null ? null : { diff };
  }

  const { predicate, expected } = buildSingleSurfacePredicate(exp);
  const view = typeof exp["view"] === "string" ? exp["view"] : undefined;
  const instance = typeof exp["instance"] === "string" ? exp["instance"] : undefined;
  const graphId = typeof exp["graph_id"] === "string" ? exp["graph_id"] : undefined;
  const res = await pollUntilMatch({
    observe: () => deps.observe(surface, { seat, since, view, instance, graphId }),
    predicate,
    expected,
    withinMs,
    pollIntervalMs,
    now: deps.now,
    sleep: deps.sleep,
  });
  return res.ok ? null : { diff: res.diff, observation: { surface, value: res.lastObserved } };
}

function buildSingleSurfacePredicate(exp: Record<string, unknown>): {
  predicate: (o: unknown) => boolean;
  expected: unknown;
} {
  if ("match" in exp) {
    return { predicate: (o) => structuralSubsetMatch(o, exp["match"]), expected: exp["match"] };
  }
  if ("contains" in exp) {
    const needle = String(exp["contains"]);
    return { predicate: (o) => containsMatch(o, needle), expected: exp["contains"] };
  }
  // The validator guarantees exactly one match mode; this is unreachable.
  throw new Error("expect has no match mode");
}

/**
 * The `equals` cross-surface executor (declarative-normalizer interface). Reads
 * each named surface, normalizes it via the injected normalizer, and passes when
 * all normalized forms are deep-equal. The normalizer's final shape rides 51-03.
 */
async function runEqualsExpect(
  equalsPayload: unknown,
  bounds: { withinMs: number; pollIntervalMs: number; since: number },
  deps: ScenarioRunnerDeps,
): Promise<string | null> {
  const surfaces = extractEqualsSurfaces(equalsPayload);
  // 51-03: the DECLARATIVE mapping is the scenario-facing form and LOWERS to the
  // runner-internal seam (A-N1) — the seam signature is unchanged, and a scenario
  // that declares its mapping no longer depends on an injected normalizer.
  const declared = isEqualsMapping(equalsPayload) ? buildDeclarativeNormalizer(equalsPayload) : undefined;
  const normalizer = declared ?? deps.normalizer;
  if (!normalizer) {
    throw new Error(
      "`equals` requires a declarative cross-surface mapping (surface -> projection) or an injected normalizer",
    );
  }
  const observeAllEqual = async (): Promise<{ equal: boolean; snapshot: unknown[] }> => {
    const snapshot = await Promise.all(
      surfaces.map(async (s) => normalizer(s, await deps.observe(s, { since: bounds.since }))),
    );
    const first = JSON.stringify(snapshot[0]);
    return { equal: snapshot.every((v) => JSON.stringify(v) === first), snapshot };
  };

  const start = deps.now();
  for (;;) {
    const { equal, snapshot } = await observeAllEqual();
    if (equal) return null;
    if (deps.now() - start >= bounds.withinMs) {
      return `cross-surface equality unmet for [${surfaces.join(", ")}]\n  normalized: ${JSON.stringify(snapshot, null, 2)}`;
    }
    await deps.sleep(bounds.pollIntervalMs);
  }
}

function extractEqualsSurfaces(payload: unknown): ExpectSurface[] {
  if (Array.isArray(payload)) return payload as ExpectSurface[];
  if (payload && typeof payload === "object") return Object.keys(payload) as ExpectSurface[];
  throw new Error("`equals` payload must name the surfaces to compare");
}

function fail(
  scenario: string,
  failedStep: number,
  diff: string,
  deps: ScenarioRunnerDeps,
  observation?: RunRecord["observation"],
): RunScenarioResult {
  const observed = observation === undefined ? {} : { observation };
  const rec: RunRecord = { scenario, verdict: "FAIL", failedStep, diff, ...observed };
  deps.appendRecord?.(rec);
  return { scenario, verdict: "FAIL", failedStep, diff, ...observed };
}
