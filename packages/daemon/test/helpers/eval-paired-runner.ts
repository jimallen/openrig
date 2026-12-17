/**
 * workspaces-q0ygw.1.7.3 (U7c): Paired EDG cost-evaluation orchestrator.
 *
 * Pure domain orchestration over two outbound ports:
 *   1. `PairedArmDriver` — executes one isolated arm (`edg_off` or `edg_on`) inside a fresh
 *      private scratch rig (or fake recorded fixture) and runs the deterministic acceptance check.
 *   2. `TaskTokenLedger` (U7b) — reads the seat's authoritative per-task physical token usage
 *      over `[window.startIso, window.endIso]`.
 *
 * Enforces:
 *   - Alternated arm order per repetition (`rep 1: off->on`, `rep 2: on->off`, ...).
 *   - Same pinned model across both arms of every pair; refuses missing pinned models loudly.
 *   - Pre-flight token ceiling refusal when `plannedRuns * projectedTokensPerRun > ceilingTokens`.
 *   - In-flight per-runtime token ceiling stop when cumulative measured physical tokens reach
 *     `ceilingTokens`, reporting all completed pairs honestly.
 *   - Complete-task physical accounting (RFC 7): charges tokens on failed/errored arms too.
 */

import {
  unmeasuredResult,
  type TaskTokenLedger,
  type TaskTokenMeasurement,
  type TaskTokenSeatRef,
  type TaskTokenWindow,
} from "./eval-ledger.js";
import {
  summarizeExcludedPairedCell,
  summarizePairedCell,
  type PairedAcceptanceVerdict,
  type PairedArmOutcome,
  type PairedCellSummary,
  type PairedEvalReport,
  type PairedGraphFacts,
  type PairedPromptDelivery,
  type PairedRepetitionOutcome,
  type RuntimeBudgetSummary,
} from "./eval-paired-report.js";
import {
  SUPPORTED_PAIRED_RUNTIMES,
  validatePairedEvalCase,
  type PairedAcceptanceSpec,
  type PairedEvalArmId,
  type PairedEvalArmSpec,
  type PairedEvalCase,
  type PairedEvalRuntime,
} from "./eval-paired-schema.js";
import { must } from "./must.js";

export interface PairedArmExecutionRequest {
  readonly caseId: string;
  readonly prompt: string;
  readonly fixtureRepo: string;
  readonly runtime: PairedEvalRuntime;
  /** Whether Code Mode is enabled for this arm (`false` when omitted). */
  readonly codeMode?: boolean;
  readonly pinnedModel: string;
  readonly arm: PairedEvalArmSpec;
  readonly repetition: number;
  readonly orderIndex: 0 | 1;
  readonly acceptance: PairedAcceptanceSpec;
}

export interface PairedArmExecutionResult {
  readonly seat: TaskTokenSeatRef;
  readonly window: TaskTokenWindow;
  readonly wallClockMs: number;
  readonly acceptance: PairedAcceptanceVerdict;
  /** Present for `edg_on` (or `null` when unavailable / `edg_off`). */
  readonly graphFacts: PairedGraphFacts | null;
  /** Non-null when seat/rig infrastructure failed before or during execution. */
  readonly error: string | null;
  /** workspaces-q0ygw.1.8: how the prompt reached the seat; a driver with no startup turn may omit it (read as `unverified`). */
  readonly delivery?: PairedPromptDelivery;
  /**
   * Optional cleanup handle invoked by `runPairedEvals` AFTER `ledger.measure(seat, window)`
   * finishes (so private `OPENRIG_HOME` / SQLite / transcript files stay alive until measured).
   */
  readonly dispose?: () => Promise<void> | void;
}

/** Outbound port driving one isolated arm (`edg_off` or `edg_on`). */
export interface PairedArmDriver {
  readonly name: string;
  executeArm(request: PairedArmExecutionRequest): Promise<PairedArmExecutionResult>;
  /**
   * workspaces-o0fxd: optional check of the driver's own prerequisites for the active runtimes, run once before
   * any arm starts. A rejection refuses the whole run. workspaces-8z5r3: `pinnedModels` are the run's pinned models,
   * so a driver can check that each resolves where its arms run.
   */
  preflight?(runtimes: readonly PairedEvalRuntime[], pinnedModels: Partial<Record<PairedEvalRuntime, string>>): Promise<void>;
  /**
   * workspaces-q0ygw.8 (F3): optional capability predicate for `codeMode: true` cells.
   * When returning `false` for a runtime, the runner excludes `(runtime, codeMode: true)` cleanly
   * with zero launches, zero budget count, `verdict: "not_run"`, and `code_mode_unsupported_for_runtime:<rt>`.
   */
  supportsCodeMode?(runtime: PairedEvalRuntime): boolean;
}

export interface PairedEvalBudgetConfig {
  /** Maximum cumulative physical tokens allowed per runtime (`null` = unlimited). */
  readonly ceilingTokensByRuntime?: Partial<Record<PairedEvalRuntime, number | null>>;
  /** Projected physical tokens per single arm run for pre-flight refusal check. */
  readonly projectedTokensPerRunByRuntime?: Partial<Record<PairedEvalRuntime, number>>;
}

export interface RunPairedEvalsOptions {
  readonly cases: readonly PairedEvalCase[];
  readonly driver: PairedArmDriver;
  readonly ledger: TaskTokenLedger;
  /** Pinned model ID per runtime (required for every active/included runtime referenced in `cases`). */
  readonly pinnedModels: Partial<Record<PairedEvalRuntime, string>>;
  readonly budget?: PairedEvalBudgetConfig;
  /**
   * Optional allowlist of runtimes to execute (`--runtimes` filter).
   * When omitted, every runtime declared in `cases` executes (default behavior).
   * Excluded runtimes launch nothing and are reported as `NOT RUN` (`verdict: "not_run"`, `excluded: true`).
   */
  readonly includedRuntimes?: readonly string[];
  /**
   * Optional allowlist of Code Mode states to execute (`--code-mode` filter: `[false]`, `[true]`, or `[false, true]`).
   * When omitted, every `codeModes` value declared on each case executes (`[false]` by default).
   * Excluded code modes launch nothing and are reported as `NOT RUN` (`verdict: "not_run"`, `excluded: true`).
   */
  readonly includedCodeModes?: readonly boolean[];
  /** Optional clock seam for deterministic `generatedAtIso` in unit tests. */
  readonly nowIso?: () => string;
}

export interface BudgetProjectionViolation {
  readonly runtime: PairedEvalRuntime;
  readonly plannedRuns: number;
  readonly projectedTokensPerRun: number;
  readonly projectedTotalTokens: number;
  readonly ceilingTokens: number;
}

export class PairedBudgetRefusalError extends Error {
  readonly violations: readonly BudgetProjectionViolation[];

  constructor(violations: readonly BudgetProjectionViolation[]) {
    const detail = violations
      .map(
        (v) =>
          `${v.runtime}: projected ${v.projectedTotalTokens.toLocaleString("en-US")} tokens `
          + `(${String(v.plannedRuns)} runs x ${v.projectedTokensPerRun.toLocaleString("en-US")}) `
          + `exceeds ceiling ${v.ceilingTokens.toLocaleString("en-US")}`,
      )
      .join("; ");
    super(`Paired eval batch refused before spending tokens — ${detail}`);
    this.name = "PairedBudgetRefusalError";
    this.violations = violations;
  }
}

/** Alternates arm order across 1-based repetitions: odd -> [edg_off, edg_on], even -> [edg_on, edg_off]. */
export function armOrderForRepetition(
  arms: readonly [PairedEvalArmSpec, PairedEvalArmSpec],
  repetition: number,
): readonly [PairedEvalArmSpec, PairedEvalArmSpec] {
  if (!Number.isSafeInteger(repetition) || repetition < 1) {
    throw new Error(`Paired eval: repetition must be a positive integer (>= 1), got ${String(repetition)}`);
  }
  const offArm = arms.find((a) => a.id === "edg_off" && !a.includeEdgSkill);
  const onArm = arms.find((a) => a.id === "edg_on" && a.includeEdgSkill);
  if (!offArm || !onArm) {
    throw new Error("Paired eval: arms must contain distinct edg_off (includeEdgSkill:false) and edg_on (includeEdgSkill:true)");
  }
  return repetition % 2 === 1 ? [offArm, onArm] : [onArm, offArm];
}

function physicalTokensForBudget(measurement: TaskTokenMeasurement): { tokens: number; unmeasuredCols: number } {
  const cols = [
    measurement.uncachedInputTokens,
    measurement.outputTokensIncludingReasoning,
    measurement.cacheReadTokens,
    measurement.cacheWriteTokens,
  ];
  let tokens = 0;
  let unmeasuredCols = 0;
  for (const col of cols) {
    if (typeof col === "number" && Number.isFinite(col) && col >= 0) {
      tokens += col;
    } else {
      unmeasuredCols++;
    }
  }
  return { tokens, unmeasuredCols };
}

/**
 * Checks pre-flight projected token spend against per-runtime ceilings.
 * Throws `PairedBudgetRefusalError` before executing any run if any runtime's projection exceeds its ceiling.
 */
export function assertPairedBudgetPreflight(
  cases: readonly PairedEvalCase[],
  budget: PairedEvalBudgetConfig = {},
  includedRuntimeSet?: ReadonlySet<PairedEvalRuntime>,
  includedCodeModeSet?: ReadonlySet<boolean>,
  supportsCodeModeForRuntime?: (runtime: PairedEvalRuntime) => boolean,
): Map<PairedEvalRuntime, { plannedPairs: number; projectedTokens: number | null; ceilingTokens: number | null }> {
  const plannedPairsByRuntime: Map<PairedEvalRuntime, number> = new Map();
  for (const c of cases) {
    const caseCodeModes = c.codeModes ?? [false];
    for (const rt of c.runtimes) {
      if (includedRuntimeSet && !includedRuntimeSet.has(rt)) continue;
      const activeCodeModeCount = caseCodeModes.filter(
        (cm) =>
          (!includedCodeModeSet || includedCodeModeSet.has(cm))
          && (!cm || !supportsCodeModeForRuntime || supportsCodeModeForRuntime(rt)),
      ).length;
      if (activeCodeModeCount === 0) continue;
      plannedPairsByRuntime.set(rt, (plannedPairsByRuntime.get(rt) ?? 0) + c.repetitions * activeCodeModeCount);
    }
  }

  const info: Map<PairedEvalRuntime, { plannedPairs: number; projectedTokens: number | null; ceilingTokens: number | null }> = new Map();
  const violations: BudgetProjectionViolation[] = [];

  for (const [runtime, plannedPairs] of plannedPairsByRuntime.entries()) {
    const rawCeiling = budget.ceilingTokensByRuntime?.[runtime];
    const ceilingTokens = rawCeiling === undefined ? null : rawCeiling;
    if (ceilingTokens !== null && (!Number.isSafeInteger(ceilingTokens) || ceilingTokens < 0)) {
      throw new Error(`Paired eval: invalid ceilingTokens for runtime "${runtime}": ${String(ceilingTokens)}`);
    }
    const perRun = budget.projectedTokensPerRunByRuntime?.[runtime];
    if (perRun !== undefined && (!Number.isSafeInteger(perRun) || perRun < 0)) {
      throw new Error(`Paired eval: invalid projectedTokensPerRun for runtime "${runtime}": ${String(perRun)}`);
    }
    const plannedRuns = plannedPairs * 2;
    const projectedTokens = perRun !== undefined ? plannedRuns * perRun : null;
    info.set(runtime, { plannedPairs, projectedTokens, ceilingTokens });

    if (ceilingTokens !== null && projectedTokens !== null && projectedTokens > ceilingTokens) {
      violations.push({
        runtime,
        plannedRuns,
        projectedTokensPerRun: must(perRun),
        projectedTotalTokens: projectedTokens,
        ceilingTokens,
      });
    }
  }

  if (violations.length > 0) {
    throw new PairedBudgetRefusalError(violations);
  }
  return info;
}

/** Runs all paired cases across configured runtimes and repetitions, producing a full JSON-serializable report. */
export async function runPairedEvals(options: RunPairedEvalsOptions): Promise<PairedEvalReport> {
  const { cases, driver, ledger, pinnedModels, budget = {}, includedRuntimes, includedCodeModes } = options;
  const nowIso = options.nowIso ?? (() => new Date().toISOString());

  let includedRuntimeSet: Set<PairedEvalRuntime> | undefined;
  if (includedRuntimes !== undefined) {
    if (includedRuntimes.length === 0) {
      throw new Error("Paired eval: includedRuntimes must be a non-empty list of supported runtimes");
    }
    includedRuntimeSet = new Set();
    for (const rt of includedRuntimes) {
      if (!(SUPPORTED_PAIRED_RUNTIMES as readonly string[]).includes(rt)) {
        throw new Error(
          `Paired eval: unknown runtime ${JSON.stringify(rt)} in includedRuntimes (supported: ${SUPPORTED_PAIRED_RUNTIMES.join(", ")})`,
        );
      }
      includedRuntimeSet.add(rt as PairedEvalRuntime);
    }
  }

  let includedCodeModeSet: Set<boolean> | undefined;
  if (includedCodeModes !== undefined) {
    if (includedCodeModes.length === 0) {
      throw new Error("Paired eval: includedCodeModes must be a non-empty list of booleans");
    }
    includedCodeModeSet = new Set();
    for (const cm of includedCodeModes) {
      if (typeof cm !== "boolean") {
        throw new Error(`Paired eval: invalid codeMode ${JSON.stringify(cm)} in includedCodeModes (expected boolean)`);
      }
      includedCodeModeSet.add(cm);
    }
  }

  // Validate and canonicalize every case and enforce unique case.id before spending any tokens.
  const validatedCases: PairedEvalCase[] = [];
  const seenCaseIds: Set<string> = new Set();
  for (let i = 0; i < cases.length; i++) {
    const check = validatePairedEvalCase(cases[i]);
    if (!check.ok) {
      throw new Error(
        `Paired eval: invalid case at index ${String(i)}: ${check.errors.map((e) => `${e.code}(${e.path})`).join(", ")}`,
      );
    }
    if (seenCaseIds.has(check.case.id)) {
      throw new Error(`Paired eval: duplicate case id "${check.case.id}"`);
    }
    seenCaseIds.add(check.case.id);
    validatedCases.push(check.case);
  }

  // Partition referenced runtimes into active (in-scope) vs excluded (`--runtimes` filter).
  // Only active runtimes require a pinned model and budget pre-flight; excluded runtimes launch nothing.
  const referencedRuntimes: Set<PairedEvalRuntime> = new Set();
  for (const c of validatedCases) {
    for (const rt of c.runtimes) referencedRuntimes.add(rt);
  }
  const activeRuntimes: Set<PairedEvalRuntime> = new Set();
  const excludedRuntimes: PairedEvalRuntime[] = [];
  for (const rt of referencedRuntimes) {
    if (includedRuntimeSet && !includedRuntimeSet.has(rt)) {
      excludedRuntimes.push(rt);
    } else {
      activeRuntimes.add(rt);
    }
  }
  for (const rt of activeRuntimes) {
    const m = pinnedModels[rt];
    if (typeof m !== "string" || m.trim().length === 0) {
      throw new Error(`Paired eval: missing pinned model for runtime "${rt}"`);
    }
  }

  const referencedCodeModes: Set<boolean> = new Set();
  for (const c of validatedCases) {
    for (const cm of c.codeModes ?? [false]) referencedCodeModes.add(cm);
  }
  const excludedCodeModes: boolean[] = [];
  for (const cm of referencedCodeModes) {
    if (includedCodeModeSet && !includedCodeModeSet.has(cm)) {
      excludedCodeModes.push(cm);
    }
  }

  const supportsCodeModeForRuntime = driver.supportsCodeMode
    ? (rt: PairedEvalRuntime): boolean => {
        if (!driver.supportsCodeMode) throw new Error("Expected driver.supportsCodeMode");
        return driver.supportsCodeMode(rt);
      }
    : undefined;
  const unsupportedCodeModeRuntimes: PairedEvalRuntime[] = [];
  if (supportsCodeModeForRuntime) {
    for (const rt of activeRuntimes) {
      const needsCodeMode = validatedCases.some(
        (c) =>
          c.runtimes.includes(rt)
          && (c.codeModes ?? [false]).includes(true)
          && (!includedCodeModeSet || includedCodeModeSet.has(true)),
      );
      if (needsCodeMode && !supportsCodeModeForRuntime(rt)) {
        unsupportedCodeModeRuntimes.push(rt);
      }
    }
  }

  // Enforce pre-flight budget projection refusal before starting any arm (active & supported cells only).
  const preflight = assertPairedBudgetPreflight(
    validatedCases,
    budget,
    includedRuntimeSet,
    includedCodeModeSet,
    supportsCodeModeForRuntime,
  );
  if (driver.preflight) await driver.preflight([...activeRuntimes], pinnedModels);

  const spentByRuntime: Map<PairedEvalRuntime, number> = new Map();
  const completedPairsByRuntime: Map<PairedEvalRuntime, number> = new Map();
  const stoppedByBudgetRuntime: Set<PairedEvalRuntime> = new Set();
  const unmeasuredColsByRuntime: Map<PairedEvalRuntime, number> = new Map();
  const warnings: string[] = [
    ...excludedRuntimes.map((rt) => `runtime_excluded_by_filter:${rt}`),
    ...excludedCodeModes.map((cm) => `code_mode_excluded_by_filter:${cm ? "on" : "off"}`),
    ...unsupportedCodeModeRuntimes.map((rt) => `code_mode_unsupported_for_runtime:${rt}`),
  ];
  const allPairs: PairedRepetitionOutcome[] = [];
  const pairsByCellKey: Map<string, PairedRepetitionOutcome[]> = new Map();

  for (const rt of activeRuntimes) {
    spentByRuntime.set(rt, 0);
    completedPairsByRuntime.set(rt, 0);
    unmeasuredColsByRuntime.set(rt, 0);
  }

  async function executeAndMeasureArm(
    evalCase: PairedEvalCase,
    runtime: PairedEvalRuntime,
    codeMode: boolean,
    pinnedModel: string,
    arm: PairedEvalArmSpec,
    repetition: number,
    orderIndex: 0 | 1,
  ): Promise<PairedArmOutcome> {
    let execResult: PairedArmExecutionResult;
    try {
      execResult = await driver.executeArm({
        caseId: evalCase.id,
        prompt: evalCase.prompt,
        fixtureRepo: evalCase.fixtureRepo,
        runtime,
        codeMode,
        pinnedModel,
        arm,
        repetition,
        orderIndex,
        acceptance: evalCase.acceptance,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`driver_error:${evalCase.id}:${runtime}:rep${String(repetition)}:${arm.id}:${msg}`);
      const failedTokens = unmeasuredResult("driver_error", [`driver_error:${msg}`]);
      const { unmeasuredCols } = physicalTokensForBudget(failedTokens);
      unmeasuredColsByRuntime.set(runtime, (unmeasuredColsByRuntime.get(runtime) ?? 0) + unmeasuredCols);
      return {
        arm: arm.id,
        orderIndex,
        wallClockMs: 0,
        acceptance: { pass: false, exitCode: null, summary: `driver error: ${msg}` },
        tokens: failedTokens,
        graphFacts: null,
        error: msg,
        delivery: { mode: "unverified", reason: "driver_error" },
      };
    }

    let tokens: TaskTokenMeasurement;
    let ledgerError: string | null = null;
    try {
      tokens = await ledger.measure(execResult.seat, execResult.window);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ledgerError = `ledger_error:${evalCase.id}:${runtime}:rep${String(repetition)}:${arm.id}:${msg}`;
      warnings.push(ledgerError);
      tokens = unmeasuredResult("ledger_error", [`ledger_error:${msg}`]);
    } finally {
      if (execResult.dispose) {
        try {
          await execResult.dispose();
        } catch (disposeErr) {
          const msg = disposeErr instanceof Error ? disposeErr.message : String(disposeErr);
          warnings.push(`dispose_error:${evalCase.id}:${runtime}:rep${String(repetition)}:${arm.id}:${msg}`);
        }
      }
    }

    // workspaces-90d91 (U7h): an errored arm that recorded zero turns and zero tokens (never ran)
    // must report as unmeasured rather than "measured 0", so bounded-budget halts fire immediately.
    if (execResult.error !== null && tokens.turns === 0) {
      const check = physicalTokensForBudget(tokens);
      if (check.tokens === 0 && check.unmeasuredCols < 4) {
        tokens = unmeasuredResult(tokens.source, [...tokens.warnings, "arm_never_ran_unmeasured"]);
      }
    }

    let armError = execResult.error ?? ledgerError;
    if (tokens.model !== null && tokens.model !== pinnedModel) {
      const mismatch = `model_pin_mismatch:${evalCase.id}:${runtime}:rep${String(repetition)}:${arm.id}:expected=${pinnedModel}:observed=${tokens.model}`;
      warnings.push(mismatch);
      armError = armError ?? mismatch;
    } else if (tokens.model === null && ledgerError === null) {
      // F1: ANY null model (including empty/zero-turn transcripts) fails model-pin verification.
      const unverified = `model_pin_unverified:${evalCase.id}:${runtime}:rep${String(repetition)}:${arm.id}:expected=${pinnedModel}:observed=null`;
      warnings.push(unverified);
      armError = armError ?? unverified;
    }
    for (const w of tokens.warnings) {
      warnings.push(`ledger_warning:${evalCase.id}:${runtime}:rep${String(repetition)}:${arm.id}:${w}`);
    }

    const { tokens: physicalTokens, unmeasuredCols } = physicalTokensForBudget(tokens);
    spentByRuntime.set(runtime, (spentByRuntime.get(runtime) ?? 0) + physicalTokens);
    unmeasuredColsByRuntime.set(runtime, (unmeasuredColsByRuntime.get(runtime) ?? 0) + unmeasuredCols);

    return {
      arm: arm.id,
      orderIndex,
      wallClockMs: execResult.wallClockMs,
      acceptance: execResult.acceptance,
      tokens,
      graphFacts: arm.id === "edg_on" ? execResult.graphFacts : null,
      error: armError,
      ...(execResult.delivery !== undefined ? { delivery: execResult.delivery } : {}),
    };
  }

  function checkBudgetHaltAfterArm(
    runtime: PairedEvalRuntime,
    ceiling: number | null,
    outcome: PairedArmOutcome,
  ): boolean {
    if (ceiling === null) return false;
    let halted = false;
    const spent = spentByRuntime.get(runtime) ?? 0;
    if (spent >= ceiling) {
      if (!stoppedByBudgetRuntime.has(runtime)) {
        stoppedByBudgetRuntime.add(runtime);
        warnings.push(`budget_ceiling_reached:${runtime}:spent=${String(spent)}:ceiling=${String(ceiling)}`);
      }
      halted = true;
    }
    if (physicalTokensForBudget(outcome.tokens).unmeasuredCols === 4) {
      if (!stoppedByBudgetRuntime.has(runtime)) {
        stoppedByBudgetRuntime.add(runtime);
        warnings.push(`budget_unmeasured_halt:${runtime}:ceiling=${String(ceiling)}`);
      }
      halted = true;
    }
    return halted;
  }

  for (const evalCase of validatedCases) {
    const caseCodeModes = evalCase.codeModes ?? [false];
    for (const runtime of evalCase.runtimes) {
      if (!activeRuntimes.has(runtime)) continue;
      const pinnedModel = must(pinnedModels[runtime]).trim();
      const ceiling = preflight.get(runtime)?.ceilingTokens ?? null;

      for (const codeMode of caseCodeModes) {
        if (includedCodeModeSet && !includedCodeModeSet.has(codeMode)) continue;
        if (codeMode && supportsCodeModeForRuntime && !supportsCodeModeForRuntime(runtime)) continue;
        const cellKey = `${evalCase.id}::${runtime}::${codeMode ? "on" : "off"}`;
        if (!pairsByCellKey.has(cellKey)) pairsByCellKey.set(cellKey, []);

        for (let rep = 1; rep <= evalCase.repetitions; rep++) {
          if (stoppedByBudgetRuntime.has(runtime)) break;
          if (ceiling !== null && (spentByRuntime.get(runtime) ?? 0) >= ceiling) {
            stoppedByBudgetRuntime.add(runtime);
            warnings.push(
              `budget_ceiling_reached:${runtime}:spent=${String(spentByRuntime.get(runtime) ?? 0)}:ceiling=${String(ceiling)}`,
            );
            break;
          }

          const [firstArmSpec, secondArmSpec] = armOrderForRepetition(evalCase.arms, rep);
          const firstOutcome = await executeAndMeasureArm(evalCase, runtime, codeMode, pinnedModel, firstArmSpec, rep, 0);

          // F2: Enforce ceiling AND all-unmeasured halts BETWEEN arm 1 and arm 2 so arm 2 never
          // launches after arm 1 already crossed the ceiling or produced an unmeasured reading.
          if (checkBudgetHaltAfterArm(runtime, ceiling, firstOutcome)) {
            break;
          }

          const secondOutcome = await executeAndMeasureArm(evalCase, runtime, codeMode, pinnedModel, secondArmSpec, rep, 1);

          const edgOff = firstOutcome.arm === "edg_off" ? firstOutcome : secondOutcome;
          const edgOn = firstOutcome.arm === "edg_on" ? firstOutcome : secondOutcome;
          const firstArm: PairedEvalArmId = firstArmSpec.id;

          const pairOutcome: PairedRepetitionOutcome = {
            caseId: evalCase.id,
            runtime,
            codeMode,
            pinnedModel,
            repetition: rep,
            firstArm,
            edgOff,
            edgOn,
          };
          allPairs.push(pairOutcome);
          must(pairsByCellKey.get(cellKey)).push(pairOutcome);
          completedPairsByRuntime.set(runtime, (completedPairsByRuntime.get(runtime) ?? 0) + 1);

          checkBudgetHaltAfterArm(runtime, ceiling, secondOutcome);
        }
      }
    }
  }

  const cells: PairedCellSummary[] = [];
  for (const evalCase of validatedCases) {
    const caseCodeModes = evalCase.codeModes ?? [false];
    for (const runtime of evalCase.runtimes) {
      for (const codeMode of caseCodeModes) {
        const isUnsupportedCodeMode = codeMode && supportsCodeModeForRuntime !== undefined && !supportsCodeModeForRuntime(runtime);
        const isExcluded =
          !activeRuntimes.has(runtime)
          || (includedCodeModeSet !== undefined && !includedCodeModeSet.has(codeMode))
          || isUnsupportedCodeMode;
        if (isExcluded) {
          cells.push(
            summarizeExcludedPairedCell({
              caseId: evalCase.id,
              caseName: evalCase.name,
              taskKind: evalCase.taskKind ?? null,
              edgRole: evalCase.edgRole ?? null,
              runtime,
              codeMode,
              pinnedModel: pinnedModels[runtime] !== undefined && pinnedModels[runtime].trim().length > 0 ? pinnedModels[runtime].trim() : "not_run",
            }),
          );
          continue;
        }
        const cellKey = `${evalCase.id}::${runtime}::${codeMode ? "on" : "off"}`;
        const cellPairs = pairsByCellKey.get(cellKey) ?? [];
        cells.push(
          summarizePairedCell(
            {
              caseId: evalCase.id,
              caseName: evalCase.name,
              taskKind: evalCase.taskKind ?? null,
              edgRole: evalCase.edgRole ?? null,
              runtime,
              codeMode,
              pinnedModel: must(pinnedModels[runtime]).trim(),
            },
            cellPairs,
          ),
        );
      }
    }
  }

  const budgets: RuntimeBudgetSummary[] = [];
  for (const runtime of referencedRuntimes) {
    const pf = preflight.get(runtime);
    if (!activeRuntimes.has(runtime) || !pf) {
      budgets.push({
        runtime,
        pinnedModel: pinnedModels[runtime] !== undefined && pinnedModels[runtime].trim().length > 0 ? pinnedModels[runtime].trim() : "not_run",
        ceilingTokens: budget.ceilingTokensByRuntime?.[runtime] ?? null,
        projectedTokens: null,
        measuredPhysicalTokens: null,
        completedPairs: 0,
        plannedPairs: 0,
        stoppedByBudget: false,
        unmeasuredColumnsEncountered: 0,
        excluded: true,
      });
      continue;
    }
    budgets.push({
      runtime,
      pinnedModel: must(pinnedModels[runtime]).trim(),
      ceilingTokens: pf.ceilingTokens,
      projectedTokens: pf.projectedTokens,
      measuredPhysicalTokens: spentByRuntime.get(runtime) ?? 0,
      completedPairs: completedPairsByRuntime.get(runtime) ?? 0,
      plannedPairs: pf.plannedPairs,
      stoppedByBudget: stoppedByBudgetRuntime.has(runtime),
      unmeasuredColumnsEncountered: unmeasuredColsByRuntime.get(runtime) ?? 0,
      excluded: false,
    });
  }

  return {
    schemaVersion: 1,
    driver: driver.name,
    generatedAtIso: nowIso(),
    excludedRuntimes,
    excludedCodeModes,
    budgets,
    cells,
    pairs: allPairs,
    warnings,
  };
}
