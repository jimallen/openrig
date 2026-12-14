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
  summarizePairedCell,
  type PairedAcceptanceVerdict,
  type PairedArmOutcome,
  type PairedCellSummary,
  type PairedEvalReport,
  type PairedGraphFacts,
  type PairedRepetitionOutcome,
  type RuntimeBudgetSummary,
} from "./eval-paired-report.js";
import {
  validatePairedEvalCase,
  type PairedAcceptanceSpec,
  type PairedEvalArmId,
  type PairedEvalArmSpec,
  type PairedEvalCase,
  type PairedEvalRuntime,
} from "./eval-paired-schema.js";

export interface PairedArmExecutionRequest {
  readonly caseId: string;
  readonly prompt: string;
  readonly fixtureRepo: string;
  readonly runtime: PairedEvalRuntime;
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
  /** Pinned model ID per runtime (required for every runtime referenced in `cases`). */
  readonly pinnedModels: Partial<Record<PairedEvalRuntime, string>>;
  readonly budget?: PairedEvalBudgetConfig;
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
          + `(${v.plannedRuns} runs x ${v.projectedTokensPerRun.toLocaleString("en-US")}) `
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
  const offArm = arms.find((a) => a.id === "edg_off" && a.includeEdgSkill === false);
  const onArm = arms.find((a) => a.id === "edg_on" && a.includeEdgSkill === true);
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
): Map<PairedEvalRuntime, { plannedPairs: number; projectedTokens: number | null; ceilingTokens: number | null }> {
  const plannedPairsByRuntime: Map<PairedEvalRuntime, number> = new Map();
  for (const c of cases) {
    for (const rt of c.runtimes) {
      plannedPairsByRuntime.set(rt, (plannedPairsByRuntime.get(rt) ?? 0) + c.repetitions);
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
        projectedTokensPerRun: perRun!,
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
  const { cases, driver, ledger, pinnedModels, budget = {} } = options;
  const nowIso = options.nowIso ?? (() => new Date().toISOString());

  // Validate and canonicalize every case and enforce unique case.id before spending any tokens.
  const validatedCases: PairedEvalCase[] = [];
  const seenCaseIds: Set<string> = new Set();
  for (let i = 0; i < cases.length; i++) {
    const check = validatePairedEvalCase(cases[i]);
    if (!check.ok) {
      throw new Error(
        `Paired eval: invalid case at index ${i}: ${check.errors.map((e) => `${e.code}(${e.path})`).join(", ")}`,
      );
    }
    if (seenCaseIds.has(check.case.id)) {
      throw new Error(`Paired eval: duplicate case id "${check.case.id}"`);
    }
    seenCaseIds.add(check.case.id);
    validatedCases.push(check.case);
  }

  // Validate pinned models up front so we never spend tokens on an unpinned runtime.
  const referencedRuntimes: Set<PairedEvalRuntime> = new Set();
  for (const c of validatedCases) {
    for (const rt of c.runtimes) referencedRuntimes.add(rt);
  }
  for (const rt of referencedRuntimes) {
    const m = pinnedModels[rt];
    if (typeof m !== "string" || m.trim().length === 0) {
      throw new Error(`Paired eval: missing pinned model for runtime "${rt}"`);
    }
  }

  // Enforce pre-flight budget projection refusal before starting any arm.
  const preflight = assertPairedBudgetPreflight(validatedCases, budget);

  const spentByRuntime: Map<PairedEvalRuntime, number> = new Map();
  const completedPairsByRuntime: Map<PairedEvalRuntime, number> = new Map();
  const stoppedByBudgetRuntime: Set<PairedEvalRuntime> = new Set();
  const unmeasuredColsByRuntime: Map<PairedEvalRuntime, number> = new Map();
  const warnings: string[] = [];
  const allPairs: PairedRepetitionOutcome[] = [];
  const pairsByCellKey: Map<string, PairedRepetitionOutcome[]> = new Map();

  for (const rt of referencedRuntimes) {
    spentByRuntime.set(rt, 0);
    completedPairsByRuntime.set(rt, 0);
    unmeasuredColsByRuntime.set(rt, 0);
  }

  async function executeAndMeasureArm(
    evalCase: PairedEvalCase,
    runtime: PairedEvalRuntime,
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
        pinnedModel,
        arm,
        repetition,
        orderIndex,
        acceptance: evalCase.acceptance,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`driver_error:${evalCase.id}:${runtime}:rep${repetition}:${arm.id}:${msg}`);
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
      };
    }

    let tokens: TaskTokenMeasurement;
    let ledgerError: string | null = null;
    try {
      tokens = await ledger.measure(execResult.seat, execResult.window);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ledgerError = `ledger_error:${evalCase.id}:${runtime}:rep${repetition}:${arm.id}:${msg}`;
      warnings.push(ledgerError);
      tokens = unmeasuredResult("ledger_error", [`ledger_error:${msg}`]);
    } finally {
      if (execResult.dispose) {
        try {
          await execResult.dispose();
        } catch (disposeErr) {
          const msg = disposeErr instanceof Error ? disposeErr.message : String(disposeErr);
          warnings.push(`dispose_error:${evalCase.id}:${runtime}:rep${repetition}:${arm.id}:${msg}`);
        }
      }
    }

    let armError = execResult.error ?? ledgerError;
    if (tokens.model !== null && tokens.model !== pinnedModel) {
      const mismatch = `model_pin_mismatch:${evalCase.id}:${runtime}:rep${repetition}:${arm.id}:expected=${pinnedModel}:observed=${tokens.model}`;
      warnings.push(mismatch);
      armError = armError ?? mismatch;
    } else if (tokens.model === null && ledgerError === null) {
      // F1: ANY null model (including empty/zero-turn transcripts) fails model-pin verification.
      const unverified = `model_pin_unverified:${evalCase.id}:${runtime}:rep${repetition}:${arm.id}:expected=${pinnedModel}:observed=null`;
      warnings.push(unverified);
      armError = armError ?? unverified;
    }
    for (const w of tokens.warnings) {
      warnings.push(`ledger_warning:${evalCase.id}:${runtime}:rep${repetition}:${arm.id}:${w}`);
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
        warnings.push(`budget_ceiling_reached:${runtime}:spent=${spent}:ceiling=${ceiling}`);
      }
      halted = true;
    }
    if (physicalTokensForBudget(outcome.tokens).unmeasuredCols === 4) {
      if (!stoppedByBudgetRuntime.has(runtime)) {
        stoppedByBudgetRuntime.add(runtime);
        warnings.push(`budget_unmeasured_halt:${runtime}:ceiling=${ceiling}`);
      }
      halted = true;
    }
    return halted;
  }

  for (const evalCase of validatedCases) {
    for (const runtime of evalCase.runtimes) {
      const pinnedModel = pinnedModels[runtime]!.trim();
      const ceiling = preflight.get(runtime)?.ceilingTokens ?? null;
      const cellKey = `${evalCase.id}::${runtime}`;
      if (!pairsByCellKey.has(cellKey)) pairsByCellKey.set(cellKey, []);

      for (let rep = 1; rep <= evalCase.repetitions; rep++) {
        if (stoppedByBudgetRuntime.has(runtime)) break;
        if (ceiling !== null && (spentByRuntime.get(runtime) ?? 0) >= ceiling) {
          stoppedByBudgetRuntime.add(runtime);
          warnings.push(
            `budget_ceiling_reached:${runtime}:spent=${spentByRuntime.get(runtime) ?? 0}:ceiling=${ceiling}`,
          );
          break;
        }

        const [firstArmSpec, secondArmSpec] = armOrderForRepetition(evalCase.arms, rep);
        const firstOutcome = await executeAndMeasureArm(evalCase, runtime, pinnedModel, firstArmSpec, rep, 0);

        // F2: Enforce ceiling AND all-unmeasured halts BETWEEN arm 1 and arm 2 so arm 2 never
        // launches after arm 1 already crossed the ceiling or produced an unmeasured reading.
        if (checkBudgetHaltAfterArm(runtime, ceiling, firstOutcome)) {
          break;
        }

        const secondOutcome = await executeAndMeasureArm(evalCase, runtime, pinnedModel, secondArmSpec, rep, 1);

        const edgOff = firstOutcome.arm === "edg_off" ? firstOutcome : secondOutcome;
        const edgOn = firstOutcome.arm === "edg_on" ? firstOutcome : secondOutcome;
        const firstArm: PairedEvalArmId = firstArmSpec.id;

        const pairOutcome: PairedRepetitionOutcome = {
          caseId: evalCase.id,
          runtime,
          pinnedModel,
          repetition: rep,
          firstArm,
          edgOff,
          edgOn,
        };
        allPairs.push(pairOutcome);
        pairsByCellKey.get(cellKey)!.push(pairOutcome);
        completedPairsByRuntime.set(runtime, (completedPairsByRuntime.get(runtime) ?? 0) + 1);

        checkBudgetHaltAfterArm(runtime, ceiling, secondOutcome);
      }
    }
  }

  const cells: PairedCellSummary[] = [];
  for (const evalCase of validatedCases) {
    for (const runtime of evalCase.runtimes) {
      const cellKey = `${evalCase.id}::${runtime}`;
      const cellPairs = pairsByCellKey.get(cellKey) ?? [];
      cells.push(
        summarizePairedCell(
          {
            caseId: evalCase.id,
            caseName: evalCase.name,
            taskKind: evalCase.taskKind ?? null,
            runtime,
            pinnedModel: pinnedModels[runtime]!.trim(),
          },
          cellPairs,
        ),
      );
    }
  }

  const budgets: RuntimeBudgetSummary[] = [];
  for (const runtime of referencedRuntimes) {
    const pf = preflight.get(runtime)!;
    budgets.push({
      runtime,
      pinnedModel: pinnedModels[runtime]!.trim(),
      ceilingTokens: pf.ceilingTokens,
      projectedTokens: pf.projectedTokens,
      measuredPhysicalTokens: spentByRuntime.get(runtime) ?? 0,
      completedPairs: completedPairsByRuntime.get(runtime) ?? 0,
      plannedPairs: pf.plannedPairs,
      stoppedByBudget: stoppedByBudgetRuntime.has(runtime),
      unmeasuredColumnsEncountered: unmeasuredColsByRuntime.get(runtime) ?? 0,
    });
  }

  return {
    schemaVersion: 1,
    driver: driver.name,
    generatedAtIso: nowIso(),
    budgets,
    cells,
    pairs: allPairs,
    warnings,
  };
}
