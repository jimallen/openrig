import { requirePresent } from "./helpers/require-present.js";
/**
 * workspaces-q0ygw.1.7.3 (U7c): Contract tests for paired EDG cost evaluation:
 *   1. Declarative schema validation (`kind: "paired"`).
 *   2. Pure domain runner, alternated arm order, budget preflight refusal & in-flight stop,
 *      regret condition (`R_b <= 0`), and per-column `"unmeasured"` exclusion on in-memory fakes.
 *   3. Deterministic acceptance check (`shell: false`, `expectFiles`, timeout) & `RigPairedArmDriver`
 *      fresh scratch-rig isolation.
 *   4. End-to-end `runPairedEvalCli` (`--paired --provider fake`) execution backed by real
 *      U7a measured fixtures across all 3 runtimes (`claude-code`, `codex`, `pi`).
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadPairedEvalCasesFromDir } from "./helpers/eval-cases.js";
import type { TaskTokenLedger, TaskTokenMeasurement } from "./helpers/eval-ledger.js";
import { parseRuntimesOption, runPairedEvalCli } from "./helpers/eval-paired-cli.js";
import { FakePairedArmDriver, fakePairedArmKey } from "./helpers/eval-paired-fake-driver.js";
import { median, renderPairedMarkdownReport, type PairedEvalReport } from "./helpers/eval-paired-report.js";
import {
  buildPairedScratchAgentYaml,
  buildPairedScratchRigYaml,
  DEFAULT_EDG_SKILL_REF,
  RigPairedArmDriver,
  runPairedAcceptanceCheck,
} from "./helpers/eval-paired-rig-driver.js";
import {
  armOrderForRepetition,
  PairedBudgetRefusalError,
  runPairedEvals,
  type PairedArmDriver,
} from "./helpers/eval-paired-runner.js";
import {
  DEFAULT_ACCEPTANCE_TIMEOUT_MS,
  isSafeRelativePath,
  validatePairedEvalCase,
  type PairedEvalCase,
} from "./helpers/eval-paired-schema.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const U7A_FIXTURES_DIR = path.resolve(HERE, "../../test-system/evals/fixtures/usage");

function samplePairedCase(overrides: Partial<PairedEvalCase> = {}): PairedEvalCase {
  return {
    kind: "paired",
    id: "edg-green-chain",
    name: "Green build/lint/test verification chain",
    prompt: "Run build, lint, and targeted tests, then report status.",
    fixtureRepo: "green-chain-repo",
    runtimes: ["claude-code"],
    repetitions: 3,
    arms: [
      { id: "edg_off", includeEdgSkill: false },
      { id: "edg_on", includeEdgSkill: true },
    ],
    acceptance: {
      argv: ["node", "-e", "process.exit(0)"],
      timeoutMs: DEFAULT_ACCEPTANCE_TIMEOUT_MS,
      expectExitCode: 0,
      expectFiles: [],
    },
    taskKind: "green_chain",
    ...overrides,
  };
}

function makeMemoryLedger(bySession: Record<string, TaskTokenMeasurement>): TaskTokenLedger {
  return {
    measure(seat) {
      const m = bySession[seat.sessionName];
      if (!m) {
        return Promise.reject(new Error(`no fake measurement for ${seat.sessionName}`));
      }
      return Promise.resolve(m);
    },
  };
}

describe("workspaces-q0ygw.1.7.3 (U7c): paired eval case schema validation", () => {
  it("accepts a valid kind: paired case and fills safe defaults", () => {
    const res = validatePairedEvalCase({
      kind: "paired",
      id: "case-1",
      name: "Verify green chain",
      prompt: "Build, lint, and test this package.",
      fixtureRepo: "green-chain",
      runtimes: ["claude-code", "codex", "pi"],
      repetitions: 3,
      arms: [
        { id: "edg_off", includeEdgSkill: false },
        { id: "edg_on", includeEdgSkill: true },
      ],
      acceptance: { argv: ["npm", "test"] },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.case.acceptance.timeoutMs).toBe(DEFAULT_ACCEPTANCE_TIMEOUT_MS);
      expect(res.case.acceptance.expectExitCode).toBe(0);
      expect(res.case.acceptance.expectFiles).toEqual([]);
    }
  });

  it("collects all named errors loudly on invalid kind, unsafe paths, unsupported runtime, bad arms, or bad acceptance", () => {
    const notObj = validatePairedEvalCase("not-an-object");
    expect(notObj.ok).toBe(false);
    if (!notObj.ok) {
      expect(notObj.errors).toHaveLength(1);
      expect(requirePresent(notObj.errors[0]).code).toBe("PAIRED_NOT_OBJECT");
    }

    const bad = validatePairedEvalCase({
      kind: "door",
      id: "",
      name: "",
      prompt: "",
      fixtureRepo: "../escape",
      runtimes: ["agy", "claude-code", "claude-code"],
      repetitions: 0,
      arms: [
        { id: "edg_off", includeEdgSkill: true },
        { id: "edg_off", includeEdgSkill: false },
      ],
      acceptance: {
        argv: [],
        timeoutMs: 999_999,
        expectExitCode: 300,
        expectFiles: ["/etc/passwd"],
      },
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      const codes = bad.errors.map((e) => e.code);
      expect(codes).toEqual(expect.arrayContaining([
        "KIND_NOT_PAIRED",
        "ID_MISSING",
        "NAME_MISSING",
        "PROMPT_MISSING",
        "FIXTURE_REPO_UNSAFE_PATH",
        "RUNTIME_UNSUPPORTED",
        "RUNTIME_DUPLICATE",
        "REPETITIONS_INVALID",
        "ARMS_INVALID",
        "ACCEPTANCE_ARGV_INVALID",
        "ACCEPTANCE_TIMEOUT_INVALID",
        "ACCEPTANCE_EXIT_CODE_INVALID",
        "ACCEPTANCE_FILES_INVALID",
      ]));
    }
  });

  it("loads and validates YAML paired cases from a directory via loadPairedEvalCasesFromDir", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "u7c-cases-"));
    try {
      writeFileSync(
        path.join(dir, "paired.yaml"),
        [
          "- kind: paired",
          "  id: yaml-case-1",
          "  name: YAML paired case",
          "  prompt: Verify and test.",
          "  fixtureRepo: repo-a",
          "  runtimes: [claude-code, pi]",
          "  repetitions: 2",
          "  arms:",
          "    - id: edg_off",
          "      includeEdgSkill: false",
          "    - id: edg_on",
          "      includeEdgSkill: true",
          "  acceptance:",
          "    argv: [node, -v]",
        ].join("\n"),
        "utf8",
      );
      const loaded = loadPairedEvalCasesFromDir(dir);
      expect(loaded.errors).toEqual([]);
      expect(loaded.cases).toHaveLength(1);
      expect(requirePresent(loaded.cases[0]).id).toBe("yaml-case-1");

      // F003: duplicate case id across files is rejected loudly.
      writeFileSync(
        path.join(dir, "z-paired-dup.yaml"),
        readFileSync(path.join(dir, "paired.yaml"), "utf8"),
        "utf8",
      );
      const dupLoaded = loadPairedEvalCasesFromDir(dir);
      expect(dupLoaded.errors).toEqual([{ file: "z-paired-dup.yaml", index: 0, codes: ["DUPLICATE_CASE_ID"] }]);

      // F004: NUL bytes, control chars, and backslashes are rejected by isSafeRelativePath.
      expect(isSafeRelativePath("repo\0foo")).toBe(false);
      expect(isSafeRelativePath("\0")).toBe(false);
      expect(isSafeRelativePath("foo\\bar")).toBe(false);
      expect(isSafeRelativePath("safe/sub-repo")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("workspaces-q0ygw.1.7.3 (U7c): pure domain paired runner, budget guard, and regret statistics", () => {
  it("alternates arm order across repetitions, computes medians & per-pair diffs, and reports promote_candidate when R_b <= 0", async () => {
    const c = samplePairedCase({ repetitions: 3 });
    expect(armOrderForRepetition(c.arms, 1).map((a) => a.id)).toEqual(["edg_off", "edg_on"]);
    expect(armOrderForRepetition(c.arms, 2).map((a) => a.id)).toEqual(["edg_on", "edg_off"]);
    expect(armOrderForRepetition(c.arms, 3).map((a) => a.id)).toEqual(["edg_off", "edg_on"]);

    const win = { startIso: "2026-12-14T12:00:00.000Z", endIso: "2026-12-14T12:01:00.000Z" };
    const driver = new FakePairedArmDriver({
      [fakePairedArmKey(c.id, "claude-code", "edg_off", 1)]: { sessionName: "off-1", window: win, wallClockMs: 12_000, acceptance: { pass: true, exitCode: 0, summary: "ok" } },
      [fakePairedArmKey(c.id, "claude-code", "edg_on", 1)]: { sessionName: "on-1", window: win, wallClockMs: 7_000, acceptance: { pass: true, exitCode: 0, summary: "ok" }, graphFacts: { graphRuns: 1, certifiedBypasses: 3, guardMissHalts: 0, graphResumes: 0 } },
      [fakePairedArmKey(c.id, "claude-code", "edg_off", 2)]: { sessionName: "off-2", window: win, wallClockMs: 14_000, acceptance: { pass: true, exitCode: 0, summary: "ok" } },
      [fakePairedArmKey(c.id, "claude-code", "edg_on", 2)]: { sessionName: "on-2", window: win, wallClockMs: 8_000, acceptance: { pass: true, exitCode: 0, summary: "ok" }, graphFacts: { graphRuns: 1, certifiedBypasses: 3, guardMissHalts: 0, graphResumes: 0 } },
      [fakePairedArmKey(c.id, "claude-code", "edg_off", 3)]: { sessionName: "off-3", window: win, wallClockMs: 13_000, acceptance: { pass: true, exitCode: 0, summary: "ok" } },
      [fakePairedArmKey(c.id, "claude-code", "edg_on", 3)]: { sessionName: "on-3", window: win, wallClockMs: 7_500, acceptance: { pass: true, exitCode: 0, summary: "ok" }, graphFacts: { graphRuns: 1, certifiedBypasses: 2, guardMissHalts: 1, graphResumes: 1 } },
    });

    const mk = (inT: number, outT: number, cr: number, cw: number, turns: number): TaskTokenMeasurement => ({
      uncachedInputTokens: inT,
      outputTokensIncludingReasoning: outT,
      cacheReadTokens: cr,
      cacheWriteTokens: cw,
      costTotalUsd: null,
      turns,
      source: "fake",
      model: "claude-opus-5-5",
      warnings: [],
    });

    const ledger = makeMemoryLedger({
      "off-1": mk(1_000, 500, 120_000, 5_000, 5),
      "on-1": mk(400, 220, 40_000, 4_500, 2),
      "off-2": mk(1_200, 600, 140_000, 5_500, 6),
      "on-2": mk(500, 250, 45_000, 4_800, 2),
      "off-3": mk(1_100, 550, 130_000, 5_200, 5),
      "on-3": mk(450, 240, 42_000, 4_700, 2),
    });

    const report = await runPairedEvals({
      cases: [c],
      driver,
      ledger,
      pinnedModels: { "claude-code": "claude-opus-5-5" },
      nowIso: () => "2026-12-14T13:30:00.000Z",
    });

    expect(driver.executedOrder.map((e) => `${String(e.repetition)}:${e.arm}:${String(e.includeEdgSkill)}`)).toEqual([
      "1:edg_off:false",
      "1:edg_on:true",
      "2:edg_on:true",
      "2:edg_off:false",
      "3:edg_off:false",
      "3:edg_on:true",
    ]);
    expect(report.cells).toHaveLength(1);
    const cell = requirePresent(report.cells[0]);
    expect(cell.verdict).toBe("promote_candidate");
    expect(cell.regret).toBe(0);
    expect(cell.regretOk).toBe(true);
    expect(cell.uncachedInputTokens.medianOff).toBe(1_100);
    expect(cell.uncachedInputTokens.medianOn).toBe(450);
    expect(cell.uncachedInputTokens.medianPairedDiff).toBe(-650);
    expect(cell.cacheReadTokens.medianPairedDiff).toBe(-88_000);
    expect(cell.turns.medianPairedDiff).toBe(-3);
    expect(cell.edgOnGraphFacts).toEqual({
      totalGraphRuns: 3,
      totalCertifiedBypasses: 8,
      totalGuardMissHalts: 1,
      totalGraphResumes: 1,
    });

    const md = renderPairedMarkdownReport(report);
    expect(md).toContain("EDG Paired Cost Evaluation Report");
    expect(md).toContain("claude-opus-5-5");
    expect(md).toContain("promote_candidate");
    expect(md).toContain("never summed into one invented scalar");
  });

  it("fails regret_failed when EDG ON lowers pass rate (R_b > 0) even if tokens fall, and excludes unmeasured columns without zero-filling", async () => {
    const c = samplePairedCase({ repetitions: 2 });
    const win = { startIso: "2026-12-14T12:00:00.000Z", endIso: "2026-12-14T12:01:00.000Z" };
    const driver = new FakePairedArmDriver({
      [fakePairedArmKey(c.id, "claude-code", "edg_off", 1)]: { sessionName: "off-1", window: win, wallClockMs: 10_000, acceptance: { pass: true, exitCode: 0, summary: "ok" } },
      [fakePairedArmKey(c.id, "claude-code", "edg_on", 1)]: { sessionName: "on-1", window: win, wallClockMs: 5_000, acceptance: { pass: true, exitCode: 0, summary: "ok" } },
      [fakePairedArmKey(c.id, "claude-code", "edg_off", 2)]: { sessionName: "off-2", window: win, wallClockMs: 10_000, acceptance: { pass: true, exitCode: 0, summary: "ok" } },
      [fakePairedArmKey(c.id, "claude-code", "edg_on", 2)]: { sessionName: "on-2", window: win, wallClockMs: 5_000, acceptance: { pass: false, exitCode: 1, summary: "test failed" } },
    });

    const ledger = makeMemoryLedger({
      "off-1": { uncachedInputTokens: 1_000, outputTokensIncludingReasoning: 400, cacheReadTokens: 50_000, cacheWriteTokens: 2_000, costTotalUsd: null, turns: 4, source: "fake", model: "claude-opus-5-5", warnings: [] },
      "on-1": { uncachedInputTokens: 500, outputTokensIncludingReasoning: 200, cacheReadTokens: 20_000, cacheWriteTokens: 1_000, costTotalUsd: null, turns: 2, source: "fake", model: "claude-opus-5-5", warnings: [] },
      "off-2": { uncachedInputTokens: 1_200, outputTokensIncludingReasoning: 420, cacheReadTokens: 52_000, cacheWriteTokens: 2_100, costTotalUsd: null, turns: 4, source: "fake", model: "claude-opus-5-5", warnings: [] },
      // cacheWriteTokens is "unmeasured" on rep 2 -> excluded ONLY from cacheWriteTokens, never zero-filled!
      "on-2": { uncachedInputTokens: 600, outputTokensIncludingReasoning: 210, cacheReadTokens: 22_000, cacheWriteTokens: "unmeasured", costTotalUsd: null, turns: 2, source: "fake", model: "claude-opus-5-5", warnings: ["missing_cw"] },
    });

    const report = await runPairedEvals({
      cases: [c],
      driver,
      ledger,
      pinnedModels: { "claude-code": "claude-opus-5-5" },
    });

    const cell = requirePresent(report.cells[0]);
    expect(cell.verdict).toBe("regret_failed");
    expect(cell.regret).toBeCloseTo(0.5);
    expect(cell.regretOk).toBe(false);
    expect(cell.uncachedInputTokens.includedPairs).toBe(2);
    expect(cell.uncachedInputTokens.excludedPairs).toBe(0);
    expect(cell.cacheWriteTokens.includedPairs).toBe(1);
    expect(cell.cacheWriteTokens.excludedPairs).toBe(1);
    expect(cell.cacheWriteTokens.medianPairedDiff).toBe(-1_000);
    expect(requirePresent(report.budgets[0]).unmeasuredColumnsEncountered).toBe(1);
  });

  it("refuses before spending a single token when projected total exceeds ceiling, and stops in-flight when measured tokens hit ceiling", async () => {
    const c = samplePairedCase({ repetitions: 3 });
    let driverCalls = 0;
    const countingDriver: PairedArmDriver = {
      name: "counting-fake",
      executeArm(req) {
        driverCalls++;
        return Promise.resolve({
          seat: { runtime: req.runtime, sessionName: `s-${String(driverCalls)}` },
          window: { startIso: "2026-12-14T12:00:00.000Z", endIso: "2026-12-14T12:01:00.000Z" },
          wallClockMs: 1_000,
          acceptance: { pass: true, exitCode: 0, summary: "ok" },
          graphFacts: null,
          error: null,
        });
      },
    };
    const flatLedger: TaskTokenLedger = {
      measure() {
        return Promise.resolve({
          uncachedInputTokens: 1_000,
          outputTokensIncludingReasoning: 500,
          cacheReadTokens: 20_000,
          cacheWriteTokens: 3_500, // 25,000 physical tokens per arm -> 50,000 per pair
          costTotalUsd: null,
          turns: 2,
          source: "fake",
          model: "claude-opus-5-5",
          warnings: [],
        });
      },
    };

    // 1. Pre-flight refusal: 3 pairs x 2 arms x 2,000,000 projected = 12,000,000 > ceiling 10,000,000
    await expect(
      runPairedEvals({
        cases: [c],
        driver: countingDriver,
        ledger: flatLedger,
        pinnedModels: { "claude-code": "claude-opus-5-5" },
        budget: {
          ceilingTokensByRuntime: { "claude-code": 10_000_000 },
          projectedTokensPerRunByRuntime: { "claude-code": 2_000_000 },
        },
      }),
    ).rejects.toThrow(PairedBudgetRefusalError);
    expect(driverCalls).toBe(0);

    // 2. In-flight stop: ceiling 50,000 allows pair 1 (50,000 tokens), then stops before pairs 2 and 3.
    const partial = await runPairedEvals({
      cases: [c],
      driver: countingDriver,
      ledger: flatLedger,
      pinnedModels: { "claude-code": "claude-opus-5-5" },
      budget: {
        ceilingTokensByRuntime: { "claude-code": 50_000 },
        projectedTokensPerRunByRuntime: { "claude-code": 5_000 },
      },
    });
    expect(driverCalls).toBe(2); // exactly 1 pair (2 arms)
    expect(partial.pairs).toHaveLength(1);
    expect(requirePresent(partial.budgets[0]).stoppedByBudget).toBe(true);
    expect(requirePresent(partial.budgets[0]).completedPairs).toBe(1);
    expect(requirePresent(partial.budgets[0]).plannedPairs).toBe(3);
    expect(requirePresent(partial.budgets[0]).measuredPhysicalTokens).toBe(50_000);
    expect(partial.warnings.some((w) => w.startsWith("budget_ceiling_reached:claude-code"))).toBe(true);

    // 2b. Zero ceiling stops BEFORE executing even the first arm.
    driverCalls = 0;
    const zeroCeiling = await runPairedEvals({
      cases: [c],
      driver: countingDriver,
      ledger: flatLedger,
      pinnedModels: { "claude-code": "claude-opus-5-5" },
      budget: { ceilingTokensByRuntime: { "claude-code": 0 } },
    });
    expect(driverCalls).toBe(0);
    expect(requirePresent(zeroCeiling.budgets[0]).stoppedByBudget).toBe(true);
    expect(zeroCeiling.pairs).toHaveLength(0);

    // 3. Missing pinned model refuses loudly before running.
    await expect(
      runPairedEvals({
        cases: [c],
        driver: countingDriver,
        ledger: flatLedger,
        pinnedModels: {},
      }),
    ).rejects.toThrow(/missing pinned model for runtime "claude-code"/);
  });

  it("computes exact statistical medians for odd, even, and empty arrays", () => {
    expect(median([])).toBeNull();
    expect(median([10])).toBe(10);
    expect(median([30, 10, 20])).toBe(20);
    expect(median([40, 10, 30, 20])).toBe(25);
  });

  it("enforces Pareto verdict (mixed_tradeoff), regret priority over unmeasured, model-pin errors, duplicate-case refusal, and driver-error/unmeasured budget halt (F001-F003, F006)", async () => {
    const c = samplePairedCase({ repetitions: 1 });
    const win = { startIso: "2026-12-14T12:00:00.000Z", endIso: "2026-12-14T12:01:00.000Z" };

    // F001a: mixed token tradeoff (-100 uncachedInput, +10,000 output) -> mixed_tradeoff (never promote_candidate).
    const mixedReport = await runPairedEvals({
      cases: [c],
      driver: new FakePairedArmDriver({
        [fakePairedArmKey(c.id, "claude-code", "edg_off", 1)]: { sessionName: "off", window: win, wallClockMs: 1_000, acceptance: { pass: true, exitCode: 0, summary: "ok" } },
        [fakePairedArmKey(c.id, "claude-code", "edg_on", 1)]: { sessionName: "on", window: win, wallClockMs: 1_000, acceptance: { pass: true, exitCode: 0, summary: "ok" } },
      }),
      ledger: makeMemoryLedger({
        off: { uncachedInputTokens: 500, outputTokensIncludingReasoning: 1_000, cacheReadTokens: 10_000, cacheWriteTokens: 500, costTotalUsd: null, turns: 2, source: "fake", model: "claude-opus-5-5", warnings: [] },
        on: { uncachedInputTokens: 400, outputTokensIncludingReasoning: 11_000, cacheReadTokens: 10_000, cacheWriteTokens: 500, costTotalUsd: null, turns: 2, source: "fake", model: "claude-opus-5-5", warnings: [] },
      }),
      pinnedModels: { "claude-code": "claude-opus-5-5" },
    });
    expect(requirePresent(mixedReport.cells[0]).verdict).toBe("mixed_tradeoff");

    // F001b: proven capability regret (passOff=1/1, passOn=0/1) with an unmeasured column MUST still be regret_failed.
    const regretUnmeasured = await runPairedEvals({
      cases: [c],
      driver: new FakePairedArmDriver({
        [fakePairedArmKey(c.id, "claude-code", "edg_off", 1)]: { sessionName: "off", window: win, wallClockMs: 1_000, acceptance: { pass: true, exitCode: 0, summary: "ok" } },
        [fakePairedArmKey(c.id, "claude-code", "edg_on", 1)]: { sessionName: "on", window: win, wallClockMs: 1_000, acceptance: { pass: false, exitCode: 1, summary: "fail" } },
      }),
      ledger: makeMemoryLedger({
        off: { uncachedInputTokens: 500, outputTokensIncludingReasoning: 200, cacheReadTokens: 10_000, cacheWriteTokens: 500, costTotalUsd: null, turns: 2, source: "fake", model: "claude-opus-5-5", warnings: [] },
        on: { uncachedInputTokens: 200, outputTokensIncludingReasoning: 100, cacheReadTokens: "unmeasured", cacheWriteTokens: 500, costTotalUsd: null, turns: 1, source: "fake", model: "claude-opus-5-5", warnings: [] },
      }),
      pinnedModels: { "claude-code": "claude-opus-5-5" },
    });
    expect(requirePresent(regretUnmeasured.cells[0]).verdict).toBe("regret_failed");

    // F002: mismatched model marks arm errored (cannot promote) while still charging physical tokens to budget.
    const mismatchReport = await runPairedEvals({
      cases: [c],
      driver: new FakePairedArmDriver({
        [fakePairedArmKey(c.id, "claude-code", "edg_off", 1)]: { sessionName: "off", window: win, wallClockMs: 1_000, acceptance: { pass: true, exitCode: 0, summary: "ok" } },
        [fakePairedArmKey(c.id, "claude-code", "edg_on", 1)]: { sessionName: "on", window: win, wallClockMs: 500, acceptance: { pass: true, exitCode: 0, summary: "ok" } },
      }),
      ledger: makeMemoryLedger({
        off: { uncachedInputTokens: 500, outputTokensIncludingReasoning: 200, cacheReadTokens: 10_000, cacheWriteTokens: 500, costTotalUsd: null, turns: 2, source: "fake", model: "claude-opus-5-5", warnings: [] },
        on: { uncachedInputTokens: 100, outputTokensIncludingReasoning: 50, cacheReadTokens: 2_000, cacheWriteTokens: 100, costTotalUsd: null, turns: 1, source: "fake", model: "claude-haiku-4", warnings: [] },
      }),
      pinnedModels: { "claude-code": "claude-opus-5-5" },
    });
    expect(requirePresent(mismatchReport.pairs[0]).edgOn.error).toContain("model_pin_mismatch");
    expect(requirePresent(mismatchReport.cells[0]).validPairs).toBe(0);
    expect(requirePresent(mismatchReport.cells[0]).erroredPairs).toBe(1);
    expect(requirePresent(mismatchReport.cells[0]).regret).toBeNull();
    expect(requirePresent(mismatchReport.cells[0]).regretOk).toBe(false);
    expect(requirePresent(mismatchReport.cells[0]).verdict).toBe("insufficient_data");
    expect(requirePresent(mismatchReport.cells[0]).uncachedInputTokens.includedPairs).toBe(0);
    expect(requirePresent(mismatchReport.cells[0]).uncachedInputTokens.excludedPairs).toBe(1);
    expect(requirePresent(mismatchReport.budgets[0]).measuredPhysicalTokens).toBe(13_450);

    // r2 F001: errored edg_off in a 2-rep cell MUST NOT mask genuine edg_on regret on the valid pair.
    const c2 = samplePairedCase({ repetitions: 2 });
    const edgOffErrorBiased = await runPairedEvals({
      cases: [c2],
      driver: new FakePairedArmDriver({
        [fakePairedArmKey(c2.id, "claude-code", "edg_off", 1)]: { sessionName: "off1", window: win, wallClockMs: 1_000, acceptance: { pass: true, exitCode: 0, summary: "ok" } },
        [fakePairedArmKey(c2.id, "claude-code", "edg_on", 1)]: { sessionName: "on1", window: win, wallClockMs: 500, acceptance: { pass: false, exitCode: 1, summary: "fail" } },
        [fakePairedArmKey(c2.id, "claude-code", "edg_off", 2)]: { sessionName: "off2", window: win, wallClockMs: 1_000, acceptance: { pass: false, exitCode: null, summary: "infra err" }, error: "infra_err" },
        [fakePairedArmKey(c2.id, "claude-code", "edg_on", 2)]: { sessionName: "on2", window: win, wallClockMs: 500, acceptance: { pass: true, exitCode: 0, summary: "ok" } },
      }),
      ledger: makeMemoryLedger({
        off1: { uncachedInputTokens: 500, outputTokensIncludingReasoning: 200, cacheReadTokens: 10_000, cacheWriteTokens: 500, costTotalUsd: null, turns: 2, source: "fake", model: "claude-opus-5-5", warnings: [] },
        on1: { uncachedInputTokens: 100, outputTokensIncludingReasoning: 50, cacheReadTokens: 2_000, cacheWriteTokens: 100, costTotalUsd: null, turns: 1, source: "fake", model: "claude-opus-5-5", warnings: [] },
        off2: { uncachedInputTokens: 500, outputTokensIncludingReasoning: 200, cacheReadTokens: 10_000, cacheWriteTokens: 500, costTotalUsd: null, turns: 2, source: "fake", model: "claude-opus-5-5", warnings: [] },
        on2: { uncachedInputTokens: 100, outputTokensIncludingReasoning: 50, cacheReadTokens: 2_000, cacheWriteTokens: 100, costTotalUsd: null, turns: 1, source: "fake", model: "claude-opus-5-5", warnings: [] },
      }),
      pinnedModels: { "claude-code": "claude-opus-5-5" },
    });
    expect(requirePresent(edgOffErrorBiased.cells[0]).validPairs).toBe(1);
    expect(requirePresent(edgOffErrorBiased.cells[0]).erroredPairs).toBe(1);
    expect(requirePresent(edgOffErrorBiased.cells[0]).regret).toBe(1);
    expect(requirePresent(edgOffErrorBiased.cells[0]).verdict).toBe("regret_failed");

    // r2 F002: runPairedEvals uses canonical trimmed id/name/taskKind from validatePairedEvalCase.
    const trimmedDriver = new FakePairedArmDriver({
      [fakePairedArmKey("trimmed-id", "claude-code", "edg_off", 1)]: { sessionName: "off", window: win, wallClockMs: 500, acceptance: { pass: true, exitCode: 0, summary: "ok" } },
      [fakePairedArmKey("trimmed-id", "claude-code", "edg_on", 1)]: { sessionName: "on", window: win, wallClockMs: 400, acceptance: { pass: true, exitCode: 0, summary: "ok" } },
    });
    const trimmedReport = await runPairedEvals({
      cases: [samplePairedCase({ id: " trimmed-id ", name: " Trimmed Name ", taskKind: " green_chain ", repetitions: 1 })],
      driver: trimmedDriver,
      ledger: makeMemoryLedger({
        off: { uncachedInputTokens: 500, outputTokensIncludingReasoning: 200, cacheReadTokens: 10_000, cacheWriteTokens: 500, costTotalUsd: null, turns: 2, source: "fake", model: "claude-opus-5-5", warnings: [] },
        on: { uncachedInputTokens: 200, outputTokensIncludingReasoning: 100, cacheReadTokens: 4_000, cacheWriteTokens: 200, costTotalUsd: null, turns: 1, source: "fake", model: "claude-opus-5-5", warnings: [] },
      }),
      pinnedModels: { "claude-code": "claude-opus-5-5" },
    });
    expect(requirePresent(trimmedDriver.executedOrder[0]).caseId).toBe("trimmed-id");
    expect(requirePresent(trimmedReport.pairs[0]).caseId).toBe("trimmed-id");
    expect(requirePresent(trimmedReport.cells[0]).caseId).toBe("trimmed-id");
    expect(requirePresent(trimmedReport.cells[0]).caseName).toBe("Trimmed Name");
    expect(requirePresent(trimmedReport.cells[0]).taskKind).toBe("green_chain");

    // F003: duplicate case id refused loudly by runPairedEvals; invalid repetition/arms refused by armOrderForRepetition.
    await expect(
      runPairedEvals({
        cases: [c, samplePairedCase({ id: c.id })],
        driver: new FakePairedArmDriver({}),
        ledger: makeMemoryLedger({}),
        pinnedModels: { "claude-code": "claude-opus-5-5" },
      }),
    ).rejects.toThrow(/duplicate case id/);
    expect(() => armOrderForRepetition(c.arms, 0)).toThrow(/positive integer/);
    expect(() =>
      armOrderForRepetition(
        [{ id: "edg_off", includeEdgSkill: false }, { id: "edg_off", includeEdgSkill: false }],
        1,
      ),
    ).toThrow(/distinct edg_off/);

    // F006 + F2 unmeasured-budget-halt: throwing driver counts unmeasured columns AND halts immediately after arm 1.
    let throwingCalls = 0;
    const throwingDriver: PairedArmDriver = {
      name: "throwing-fake",
      executeArm() {
        throwingCalls++;
        return Promise.reject(new Error("boom"));
      },
    };
    const halted = await runPairedEvals({
      cases: [samplePairedCase({ repetitions: 3 })],
      driver: throwingDriver,
      ledger: makeMemoryLedger({}),
      pinnedModels: { "claude-code": "claude-opus-5-5" },
      budget: { ceilingTokensByRuntime: { "claude-code": 1_000_000 } },
    });
    expect(throwingCalls).toBe(1); // halted immediately after arm 1 returned all-unmeasured
    expect(requirePresent(halted.budgets[0]).unmeasuredColumnsEncountered).toBe(4);
    expect(requirePresent(halted.budgets[0]).stoppedByBudget).toBe(true);
    expect(halted.warnings.some((w) => w.startsWith("budget_unmeasured_halt:claude-code"))).toBe(true);
  });

  it("verify-qa F1 pins: ledger throw, zero-turn null model, and turns>0 null model all mark arm errored and exclude from validPairs", async () => {
    const c = samplePairedCase({ repetitions: 1 });
    const win = { startIso: "2026-12-14T12:00:00.000Z", endIso: "2026-12-14T12:01:00.000Z" };
    const makeDriver = () =>
      new FakePairedArmDriver({
        [fakePairedArmKey(c.id, "claude-code", "edg_off", 1)]: { sessionName: "off", window: win, wallClockMs: 500, acceptance: { pass: true, exitCode: 0, summary: "ok" } },
        [fakePairedArmKey(c.id, "claude-code", "edg_on", 1)]: { sessionName: "on", window: win, wallClockMs: 400, acceptance: { pass: true, exitCode: 0, summary: "ok" } },
      });
    const okMeasurement: TaskTokenMeasurement = {
      uncachedInputTokens: 500,
      outputTokensIncludingReasoning: 200,
      cacheReadTokens: 10_000,
      cacheWriteTokens: 500,
      costTotalUsd: null,
      turns: 2,
      source: "fake",
      model: "claude-opus-5-5",
      warnings: [],
    };

    // F1a: ledger.measure() throws on edg_on -> armError set, validPairs === 0, erroredPairs === 1.
    const throwLedger: TaskTokenLedger = {
      measure(seat) {
        if (seat.sessionName === "on") return Promise.reject(new Error("corrupt transcript"));
        return Promise.resolve(okMeasurement);
      },
    };
    const throwReport = await runPairedEvals({
      cases: [c],
      driver: makeDriver(),
      ledger: throwLedger,
      pinnedModels: { "claude-code": "claude-opus-5-5" },
    });
    expect(requirePresent(throwReport.pairs[0]).edgOn.error).toContain("ledger_error");
    expect(requirePresent(throwReport.cells[0]).validPairs).toBe(0);
    expect(requirePresent(throwReport.cells[0]).erroredPairs).toBe(1);
    expect(requirePresent(throwReport.cells[0]).passOn).toBe(0);
    expect(requirePresent(throwReport.cells[0]).verdict).toBe("insufficient_data");

    // F1b: empty transcript (turns === 0, model === null) -> model_pin_unverified, validPairs === 0.
    const zeroTurnNullReport = await runPairedEvals({
      cases: [c],
      driver: makeDriver(),
      ledger: makeMemoryLedger({
        off: okMeasurement,
        on: { ...okMeasurement, turns: 0, model: null },
      }),
      pinnedModels: { "claude-code": "claude-opus-5-5" },
    });
    expect(requirePresent(zeroTurnNullReport.pairs[0]).edgOn.error).toContain("model_pin_unverified");
    expect(requirePresent(zeroTurnNullReport.cells[0]).validPairs).toBe(0);
    expect(requirePresent(zeroTurnNullReport.cells[0]).erroredPairs).toBe(1);
    expect(requirePresent(zeroTurnNullReport.cells[0]).passOn).toBe(0);

    // F1c: non-empty transcript with missing model (turns > 0, model === null) -> model_pin_unverified, validPairs === 0.
    const nonzeroTurnNullReport = await runPairedEvals({
      cases: [c],
      driver: makeDriver(),
      ledger: makeMemoryLedger({
        off: okMeasurement,
        on: { ...okMeasurement, turns: 3, model: null },
      }),
      pinnedModels: { "claude-code": "claude-opus-5-5" },
    });
    expect(requirePresent(nonzeroTurnNullReport.pairs[0]).edgOn.error).toContain("model_pin_unverified");
    expect(requirePresent(nonzeroTurnNullReport.cells[0]).validPairs).toBe(0);
    expect(requirePresent(nonzeroTurnNullReport.cells[0]).erroredPairs).toBe(1);
    expect(requirePresent(nonzeroTurnNullReport.cells[0]).passOn).toBe(0);
  });

  it("verify-qa F2 pins: halts BETWEEN arm 1 and arm 2 on ceiling overrun and on arm-1 all-unmeasured", async () => {
    const c = samplePairedCase({ repetitions: 1 });
    const win = { startIso: "2026-12-14T12:00:00.000Z", endIso: "2026-12-14T12:01:00.000Z" };

    // F2a: ceiling 25,000, arm 1 spends 30,000 -> arm 2 MUST NOT run; stoppedByBudget === true + warning.
    let ceilingCalls = 0;
    const ceilingDriver: PairedArmDriver = {
      name: "f2-ceiling-driver",
      executeArm(req) {
        ceilingCalls++;
        return Promise.resolve({
          seat: { runtime: req.runtime, sessionName: `arm-${String(ceilingCalls)}` },
          window: win,
          wallClockMs: 500,
          acceptance: { pass: true, exitCode: 0, summary: "ok" },
          graphFacts: null,
          error: null,
        });
      },
    };
    const ceilingReport = await runPairedEvals({
      cases: [c],
      driver: ceilingDriver,
      ledger: makeMemoryLedger({
        "arm-1": { uncachedInputTokens: 30_000, outputTokensIncludingReasoning: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costTotalUsd: null, turns: 1, source: "fake", model: "claude-opus-5-5", warnings: [] },
        "arm-2": { uncachedInputTokens: 500_000, outputTokensIncludingReasoning: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costTotalUsd: null, turns: 1, source: "fake", model: "claude-opus-5-5", warnings: [] },
      }),
      pinnedModels: { "claude-code": "claude-opus-5-5" },
      budget: { ceilingTokensByRuntime: { "claude-code": 25_000 } },
    });
    expect(ceilingCalls).toBe(1);
    expect(requirePresent(ceilingReport.budgets[0]).measuredPhysicalTokens).toBe(30_000);
    expect(requirePresent(ceilingReport.budgets[0]).stoppedByBudget).toBe(true);
    expect(requirePresent(ceilingReport.budgets[0]).completedPairs).toBe(0);
    expect(ceilingReport.warnings.some((w) => w.startsWith("budget_ceiling_reached:claude-code"))).toBe(true);

    // F2b: arm 1 returns all-unmeasured under a bounded ceiling -> arm 2 (500,000 tokens) MUST NOT run.
    let unmeasuredCalls = 0;
    const unmeasuredDriver: PairedArmDriver = {
      name: "f2-unmeasured-driver",
      executeArm(req) {
        unmeasuredCalls++;
        return Promise.resolve({
          seat: { runtime: req.runtime, sessionName: `u-${String(unmeasuredCalls)}` },
          window: win,
          wallClockMs: 500,
          acceptance: { pass: true, exitCode: 0, summary: "ok" },
          graphFacts: null,
          error: null,
        });
      },
    };
    const unmeasuredReport = await runPairedEvals({
      cases: [c],
      driver: unmeasuredDriver,
      ledger: makeMemoryLedger({
        "u-1": { uncachedInputTokens: "unmeasured", outputTokensIncludingReasoning: "unmeasured", cacheReadTokens: "unmeasured", cacheWriteTokens: "unmeasured", costTotalUsd: null, turns: 0, source: "fake", model: null, warnings: [] },
        "u-2": { uncachedInputTokens: 500_000, outputTokensIncludingReasoning: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costTotalUsd: null, turns: 1, source: "fake", model: "claude-opus-5-5", warnings: [] },
      }),
      pinnedModels: { "claude-code": "claude-opus-5-5" },
      budget: { ceilingTokensByRuntime: { "claude-code": 60_000_000 } },
    });
    expect(unmeasuredCalls).toBe(1);
    expect(requirePresent(unmeasuredReport.budgets[0]).measuredPhysicalTokens).toBe(0);
    expect(requirePresent(unmeasuredReport.budgets[0]).stoppedByBudget).toBe(true);
    expect(requirePresent(unmeasuredReport.budgets[0]).completedPairs).toBe(0);
    expect(unmeasuredReport.warnings.some((w) => w.startsWith("budget_unmeasured_halt:claude-code"))).toBe(true);

    // workspaces-90d91 (U7h): ANY errored arm with 0 turns and 0 tokens (never ran) is converted to unmeasured
    // so bounded-budget runs halt after arm 1 rather than treating never-run arms as "measured 0".
    let neverRanCalls = 0;
    const neverRanReport = await runPairedEvals({
      cases: [samplePairedCase({ repetitions: 3 })],
      driver: {
        name: "never-ran-driver",
        executeArm(req) {
          neverRanCalls += 1;
          return Promise.resolve({
            seat: { runtime: req.runtime, sessionName: `nr-${String(neverRanCalls)}` },
            window: win,
            wallClockMs: 50,
            acceptance: { pass: false, exitCode: null, summary: "skipped" },
            graphFacts: null,
            error: "rig up failed",
          });
        },
      },
      ledger: {
        measure() {
          return Promise.resolve({
            uncachedInputTokens: 0,
            outputTokensIncludingReasoning: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costTotalUsd: null,
            turns: 0,
            source: "fake",
            model: null,
            warnings: [],
          });
        },
      },
      pinnedModels: { "claude-code": "claude-opus-5-5" },
      budget: { ceilingTokensByRuntime: { "claude-code": 60_000_000 } },
    });
    expect(neverRanCalls).toBe(1);
    expect(requirePresent(neverRanReport.budgets[0]).stoppedByBudget).toBe(true);
    expect(requirePresent(neverRanReport.budgets[0]).unmeasuredColumnsEncountered).toBe(4);
    expect(neverRanReport.warnings.some((w) => w.includes("arm_never_ran_unmeasured"))).toBe(true);
    expect(neverRanReport.warnings).toContain("budget_unmeasured_halt:claude-code:ceiling=60000000");

    // Negative control for arm_never_ran_unmeasured: an errored arm with turns===0 that DID report non-zero
    // physical tokens (e.g. aborted turn with partial usage) MUST keep and charge those measured tokens.
    const partialBilledReport = await runPairedEvals({
      cases: [samplePairedCase({ repetitions: 1 })],
      driver: {
        name: "partial-billed-driver",
        executeArm(req) {
          return Promise.resolve({
            seat: { runtime: req.runtime, sessionName: `pb-${req.arm.id}` },
            window: win,
            wallClockMs: 50,
            acceptance: { pass: false, exitCode: null, summary: "aborted" },
            graphFacts: null,
            error: "aborted mid-stream",
          });
        },
      },
      ledger: {
        measure() {
          return Promise.resolve({
            uncachedInputTokens: 1_500,
            outputTokensIncludingReasoning: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costTotalUsd: null,
            turns: 0,
            source: "fake",
            model: "claude-opus-5-5",
            warnings: [],
          });
        },
      },
      pinnedModels: { "claude-code": "claude-opus-5-5" },
      budget: { ceilingTokensByRuntime: { "claude-code": 60_000_000 } },
    });
    expect(requirePresent(partialBilledReport.budgets[0]).measuredPhysicalTokens).toBe(3_000);
    expect(requirePresent(partialBilledReport.budgets[0]).stoppedByBudget).toBe(false);
    expect(partialBilledReport.warnings.some((w) => w.includes("arm_never_ran_unmeasured"))).toBe(false);
  });
});

describe("workspaces-q0ygw.1.7.3 (U7c): deterministic acceptance check & RigPairedArmDriver isolation", () => {
  it("runs literal argv with shell: false, checks expectFiles, and detects non-zero exit", async () => {
    const ws = mkdtempSync(path.join(os.tmpdir(), "u7c-accept-"));
    const outsideDir = mkdtempSync(path.join(os.tmpdir(), "u7c-outside-"));
    try {
      writeFileSync(path.join(ws, "result.txt"), "done\n", "utf8");

      const ok = await runPairedAcceptanceCheck(ws, {
        argv: [process.execPath, "-e", "process.exit(0)"],
        timeoutMs: 10_000,
        expectExitCode: 0,
        expectFiles: ["result.txt"],
      });
      expect(ok.pass).toBe(true);
      expect(ok.exitCode).toBe(0);

      const missingFile = await runPairedAcceptanceCheck(ws, {
        argv: [process.execPath, "-e", "process.exit(0)"],
        timeoutMs: 10_000,
        expectExitCode: 0,
        expectFiles: ["missing.txt"],
      });
      expect(missingFile.pass).toBe(false);
      expect(missingFile.summary).toContain("missing files: missing.txt");

      const badExit = await runPairedAcceptanceCheck(ws, {
        argv: [process.execPath, "-e", "process.exit(2)"],
        timeoutMs: 10_000,
        expectExitCode: 0,
        expectFiles: [],
      });
      expect(badExit.pass).toBe(false);
      expect(badExit.exitCode).toBe(2);

      // ExpectFiles checked AFTER execFn so commands that emit expected files pass.
      const createdByCmd = await runPairedAcceptanceCheck(ws, {
        argv: [process.execPath, "-e", "require('node:fs').writeFileSync('emitted.txt', 'ok')"],
        timeoutMs: 10_000,
        expectExitCode: 0,
        expectFiles: ["emitted.txt"],
      });
      expect(createdByCmd.pass).toBe(true);

      // F004: symlink pointing outside workspaceDir MUST be rejected by canonical containment.
      const outsideSecret = path.join(outsideDir, "secret.txt");
      writeFileSync(outsideSecret, "nope\n", "utf8");
      symlinkSync(outsideSecret, path.join(ws, "escape-link.txt"));
      const escaped = await runPairedAcceptanceCheck(ws, {
        argv: [process.execPath, "-e", "process.exit(0)"],
        timeoutMs: 10_000,
        expectExitCode: 0,
        expectFiles: ["escape-link.txt"],
      });
      expect(escaped.pass).toBe(false);
      expect(escaped.summary).toContain("symlink escapes workspace: escape-link.txt");

      // Disallowed executable (outside literal allowlist node/npm/npx/git) fails closed.
      const disallowed = await runPairedAcceptanceCheck(ws, {
        argv: ["rm", "-rf", ws],
        timeoutMs: 10_000,
        expectExitCode: 0,
        expectFiles: [],
      });
      expect(disallowed.pass).toBe(false);
      expect(disallowed.exitCode).toBeNull();
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("builds identical v0.2 scratch-rig YAML and varies only agent.yaml skills loadout, copies fixture repo cleanly, and cleans up temp dir", async () => {
    const offYaml = buildPairedScratchRigYaml({
      rigName: "paired-c1-off",
      workspaceDir: "/tmp/ws",
      runtime: "codex",
      pinnedModel: "gpt-6.3-astra",
      includeEdgSkill: false,
      edgSkillRef: DEFAULT_EDG_SKILL_REF,
    });
    const onYaml = buildPairedScratchRigYaml({
      rigName: "paired-c1-off",
      workspaceDir: "/tmp/ws",
      runtime: "codex",
      pinnedModel: "gpt-6.3-astra",
      includeEdgSkill: true,
      edgSkillRef: DEFAULT_EDG_SKILL_REF,
    });
    expect(offYaml).toBe(onYaml);
    expect(offYaml).toContain('version: "0.2"');
    expect(offYaml).toContain('model: "gpt-6.3-astra"');

    const offAgent = buildPairedScratchAgentYaml({ includeEdgSkill: false, edgSkillRef: DEFAULT_EDG_SKILL_REF });
    const onAgent = buildPairedScratchAgentYaml({ includeEdgSkill: true, edgSkillRef: DEFAULT_EDG_SKILL_REF });
    expect(offAgent).toContain("skills: []");
    expect(onAgent).toContain('"skills/core/rig-graph"');

    const reposRoot = mkdtempSync(path.join(os.tmpdir(), "u7c-repos-"));
    try {
      const repoDir = path.join(reposRoot, "green-chain-repo");
      mkdirSync(repoDir, { recursive: true });
      writeFileSync(path.join(repoDir, "marker.txt"), "initial\n", "utf8");

      let seenWorkspace = "";
      const driver = new RigPairedArmDriver({
        fixtureReposRoot: reposRoot,
        runIsolatedRigArm(ctx) {
          seenWorkspace = ctx.workspaceDir;
          expect(existsSync(path.join(ctx.workspaceDir, "marker.txt"))).toBe(true);
          writeFileSync(path.join(ctx.workspaceDir, "artifact.txt"), "built\n", "utf8");
          return Promise.resolve({
            seat: { runtime: ctx.request.runtime, sessionName: "p-b@paired" },
            window: { startIso: "2026-12-14T12:00:00.000Z", endIso: "2026-12-14T12:00:10.000Z" },
            wallClockMs: 4_200,
            graphFacts: { graphRuns: 1, certifiedBypasses: 2, guardMissHalts: 0, graphResumes: 0 },
            error: null,
            delivery: { mode: "after_startup_turn", signal: "turn_end_hook" },
          });
        },
      });

      const c = samplePairedCase({
        acceptance: {
          argv: [process.execPath, "-e", "process.exit(0)"],
          timeoutMs: 10_000,
          expectExitCode: 0,
          expectFiles: ["marker.txt", "artifact.txt"],
        },
      });
      const out = await driver.executeArm({
        caseId: c.id,
        prompt: c.prompt,
        fixtureRepo: c.fixtureRepo,
        runtime: "codex",
        pinnedModel: "gpt-6.3-astra",
        arm: { id: "edg_on", includeEdgSkill: true },
        repetition: 1,
        orderIndex: 1,
        acceptance: c.acceptance,
      });
      expect(out.acceptance.pass).toBe(true);
      expect(out.graphFacts?.certifiedBypasses).toBe(2);
      // F005: tempRoot / openrigHome stays alive UNTIL dispose() is called (after TaskTokenLedger reads it).
      expect(existsSync(seenWorkspace)).toBe(true);
      await out.dispose?.();
      expect(existsSync(seenWorkspace)).toBe(false);
      expect(existsSync(path.join(repoDir, "artifact.txt"))).toBe(false);

      // F005 end-to-end: runPairedEvals measures via ledger BEFORE invoking driver dispose().
      let dirAliveDuringLedgerMeasure = false;
      let lastWorkspace = "";
      const lifecycleDriver = new RigPairedArmDriver({
        fixtureReposRoot: reposRoot,
        runIsolatedRigArm(ctx) {
          lastWorkspace = ctx.workspaceDir;
          writeFileSync(path.join(ctx.workspaceDir, "artifact.txt"), "built\n", "utf8");
          return Promise.resolve({
            seat: { runtime: ctx.request.runtime, sessionName: "p-b@paired" },
            window: { startIso: "2026-12-14T12:00:00.000Z", endIso: "2026-12-14T12:00:10.000Z" },
            wallClockMs: 1_000,
            graphFacts: null,
            error: null,
            delivery: { mode: "after_startup_turn", signal: "turn_end_hook" },
          });
        },
      });
      const probeLedger: TaskTokenLedger = {
        measure() {
          dirAliveDuringLedgerMeasure = existsSync(lastWorkspace);
          return Promise.resolve({
            uncachedInputTokens: 10,
            outputTokensIncludingReasoning: 5,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costTotalUsd: null,
            turns: 1,
            source: "probe",
            model: "gpt-6.3-astra",
            warnings: [],
          });
        },
      };
      await runPairedEvals({
        cases: [samplePairedCase({ runtimes: ["codex"], repetitions: 1, acceptance: c.acceptance })],
        driver: lifecycleDriver,
        ledger: probeLedger,
        pinnedModels: { codex: "gpt-6.3-astra" },
      });
      expect(dirAliveDuringLedgerMeasure).toBe(true);
      expect(existsSync(lastWorkspace)).toBe(false);

      // Default RigPairedArmDriver is wired with the live private-instance arm runner (U7f).
      const wiredDefault = new RigPairedArmDriver({ fixtureReposRoot: reposRoot });
      expect(wiredDefault.isWired).toBe(true);
    } finally {
      rmSync(reposRoot, { recursive: true, force: true });
    }
  });
});

describe("workspaces-q0ygw.1.7.3 (U7c): end-to-end run-evals.mjs --paired --provider fake with real U7a fixtures", () => {
  it("runs all 3 runtimes (claude-code, codex, pi) end-to-end, writes JSON + Markdown report, and enforces CLI budget refusal", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "u7c-e2e-"));
    try {
      const casesDir = path.join(tmp, "cases");
    mkdirSync(casesDir, { recursive: true });
    writeFileSync(
      path.join(casesDir, "paired.yaml"),
      [
        "- kind: paired",
        "  id: u7a-smoke-pair",
        "  name: U7a three-runtime paired smoke",
        '  prompt: "Reply with exactly one word: OK"',
        "  fixtureRepo: smoke-repo",
        "  runtimes: [claude-code, codex, pi]",
        "  repetitions: 2",
        "  arms:",
        "    - id: edg_off",
        "      includeEdgSkill: false",
        "    - id: edg_on",
        "      includeEdgSkill: true",
        "  acceptance:",
        "    argv: [node, -e, 'process.exit(0)']",
      ].join("\n"),
      "utf8",
    );

    // Use full boot+task window for edg_off and task-only window for edg_on across all 3 real U7a fixtures!
    const bundlePath = path.join(tmp, "fake-bundle.json");
    writeFileSync(
      bundlePath,
      JSON.stringify(
        {
          pinnedModels: {
            "claude-code": "claude-opus-5-5",
            codex: "gpt-6.3-astra",
            pi: "omlx/Qwen4-35B-A3B-oQ4e-mtp",
          },
          claudeTranscripts: {
            "p-s@u7aclaude": path.join(U7A_FIXTURES_DIR, "claude-code-transcript.jsonl"),
          },
          codexRollouts: {
            "p-s@u7acodex": path.join(U7A_FIXTURES_DIR, "codex-rollout.jsonl"),
          },
          piUsageEntriesJson: path.join(U7A_FIXTURES_DIR, "pi-usage-entries.json"),
          arms: {
            "u7a-smoke-pair:claude-code:edg_off": {
              sessionName: "p-s@u7aclaude",
              window: { startIso: "2026-12-14T12:48:00.000Z", endIso: "2026-12-14T12:49:00.000Z" },
              wallClockMs: 15_000,
              acceptance: { pass: true, exitCode: 0, summary: "ok" },
            },
            "u7a-smoke-pair:claude-code:edg_on": {
              sessionName: "p-s@u7aclaude",
              window: { startIso: "2026-12-14T12:48:30.000Z", endIso: "2026-12-14T12:49:00.000Z" },
              wallClockMs: 5_000,
              acceptance: { pass: true, exitCode: 0, summary: "ok" },
              graphFacts: { graphRuns: 1, certifiedBypasses: 2, guardMissHalts: 0, graphResumes: 0 },
            },
            "u7a-smoke-pair:codex:edg_off": {
              sessionName: "p-s@u7acodex",
              window: { startIso: "2026-12-14T12:40:00.000Z", endIso: "2026-12-14T12:42:00.000Z" },
              wallClockMs: 18_000,
              acceptance: { pass: true, exitCode: 0, summary: "ok" },
            },
            "u7a-smoke-pair:codex:edg_on": {
              sessionName: "p-s@u7acodex",
              window: { startIso: "2026-12-14T12:41:42.000Z", endIso: "2026-12-14T12:42:00.000Z" },
              wallClockMs: 4_000,
              acceptance: { pass: true, exitCode: 0, summary: "ok" },
              graphFacts: { graphRuns: 1, certifiedBypasses: 4, guardMissHalts: 0, graphResumes: 0 },
            },
            "u7a-smoke-pair:pi:edg_off": {
              sessionName: "p-s@u7api",
              window: { startIso: "2026-12-14T12:43:00.000Z", endIso: "2026-12-14T12:46:00.000Z" },
              wallClockMs: 12_000,
              acceptance: { pass: true, exitCode: 0, summary: "ok" },
            },
            "u7a-smoke-pair:pi:edg_on": {
              sessionName: "p-s@u7api",
              window: { startIso: "2026-12-14T12:45:00.000Z", endIso: "2026-12-14T12:46:00.000Z" },
              wallClockMs: 3_000,
              acceptance: { pass: true, exitCode: 0, summary: "ok" },
              graphFacts: { graphRuns: 1, certifiedBypasses: 2, guardMissHalts: 0, graphResumes: 0 },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const outJson = path.join(tmp, "out", "paired-results.json");
    const outMd = path.join(tmp, "out", "paired-report.md");

    const cliDefaults = { defaultCasesDir: casesDir, defaultFixtureReposRoot: tmp };
    const run = await runPairedEvalCli(
      [
        "--paired",
        "--provider", "fake",
        "--cases-dir", casesDir,
        "--fixtures", bundlePath,
        "--out", outJson,
        "--report", outMd,
        "--ceiling-claude", "60000000",
        "--ceiling-codex", "60000000",
        "--ceiling-pi", "60000000",
      ],
      cliDefaults,
    );
    expect(run.exitCode, run.message).toBe(0);
    expect(existsSync(outJson)).toBe(true);
    expect(existsSync(outMd)).toBe(true);

    const report = JSON.parse(readFileSync(outJson, "utf8")) as PairedEvalReport;
    expect(report.pairs).toHaveLength(6); // 3 runtimes x 2 repetitions
    expect(report.cells).toHaveLength(3);

    const ccCell = requirePresent(report.cells.find((c) => c.runtime === "claude-code"));
    expect(ccCell.verdict).toBe("promote_candidate");
    expect(ccCell.uncachedInputTokens.medianOff).toBe(8);
    expect(ccCell.uncachedInputTokens.medianOn).toBe(4);
    expect(ccCell.turns.medianOff).toBe(3);
    expect(ccCell.turns.medianOn).toBe(1);

    const cxCell = requirePresent(report.cells.find((c) => c.runtime === "codex"));
    expect(cxCell.uncachedInputTokens.medianOff).toBe(9_304);
    expect(cxCell.uncachedInputTokens.medianOn).toBe(144);
    expect(cxCell.turns.medianOff).toBe(5);
    expect(cxCell.turns.medianOn).toBe(1);

    const piCell = requirePresent(report.cells.find((c) => c.runtime === "pi"));
    expect(piCell.uncachedInputTokens.medianOff).toBe(6_853);
    expect(piCell.uncachedInputTokens.medianOn).toBe(417);
    expect(piCell.turns.medianOff).toBe(3);
    expect(piCell.turns.medianOn).toBe(1);

    const md = readFileSync(outMd, "utf8");
    expect(md).toContain("u7a-smoke-pair");
    expect(md).toContain("gpt-6.3-astra");
    expect(md).toContain("omlx/Qwen4-35B-A3B-oQ4e-mtp");

    // Pre-flight CLI budget refusal must exit 2 and refuse before spending tokens.
    const refused = await runPairedEvalCli(
      [
        "--paired",
        "--provider", "fake",
        "--cases-dir", casesDir,
        "--fixtures", bundlePath,
        "--ceiling-claude", "10000",
        "--projected-claude", "50000",
      ],
      cliDefaults,
    );
    expect(refused.exitCode).toBe(2);
    expect(refused.message).toContain("[BUDGET REFUSED]");

    // CLI guard checks: --provider rig without --models refuses on missing pinned model (not unwired); bad flags & bad JSON refuse exit 2.
    const rigMissingModels = await runPairedEvalCli(["--paired", "--provider", "rig", "--cases-dir", casesDir], {
      defaultCasesDir: casesDir,
      defaultFixtureReposRoot: tmp,
    });
    expect(rigMissingModels.exitCode).toBe(2);
    expect(rigMissingModels.message).toContain("missing pinned model");

    const missingFlagVal = await runPairedEvalCli(["--paired", "--provider", "fake", "--ceiling-claude"], {
      defaultCasesDir: casesDir,
      defaultFixtureReposRoot: tmp,
    });
    expect(missingFlagVal.exitCode).toBe(2);
    expect(missingFlagVal.message).toContain("missing required value");

    const emptyIntFlag = await runPairedEvalCli(["--paired", "--provider", "fake", "--ceiling-claude", "   "], {
      defaultCasesDir: casesDir,
      defaultFixtureReposRoot: tmp,
    });
    expect(emptyIntFlag.exitCode).toBe(2);

    const badModelsJson = await runPairedEvalCli(
      ["--paired", "--provider", "fake", "--cases-dir", casesDir, "--fixtures", bundlePath, "--models", "{not-json"],
      { defaultCasesDir: casesDir, defaultFixtureReposRoot: tmp },
    );
    expect(badModelsJson.exitCode).toBe(2);
    expect(badModelsJson.message).toContain("invalid JSON");

    // r3 F001 pin: CLI summary uses validPairs denominator + [err:N] matching PairedCellSummary & Markdown.
    const errBundlePath = path.join(tmp, "err-bundle.json");
    writeFileSync(
      errBundlePath,
      JSON.stringify({
        pinnedModels: {
          "claude-code": "claude-opus-5-5",
          codex: "gpt-6.3-astra",
          pi: "omlx/Qwen4-35B-A3B-oQ4e-mtp",
        },
        claudeTranscripts: { "p-s@u7aclaude": path.join(U7A_FIXTURES_DIR, "claude-code-transcript.jsonl") },
        codexRollouts: { "p-s@u7acodex": path.join(U7A_FIXTURES_DIR, "codex-rollout.jsonl") },
        piUsageEntriesJson: path.join(U7A_FIXTURES_DIR, "pi-usage-entries.json"),
        arms: {
          "u7a-smoke-pair:claude-code:rep1:edg_off": {
            sessionName: "p-s@u7aclaude",
            window: { startIso: "2026-12-14T12:48:00.000Z", endIso: "2026-12-14T12:49:00.000Z" },
            wallClockMs: 5_000,
            acceptance: { pass: true, exitCode: 0, summary: "ok" },
          },
          "u7a-smoke-pair:claude-code:rep1:edg_on": {
            sessionName: "p-s@u7aclaude",
            window: { startIso: "2026-12-14T12:48:30.000Z", endIso: "2026-12-14T12:49:00.000Z" },
            wallClockMs: 4_000,
            acceptance: { pass: false, exitCode: 1, summary: "fail" },
          },
          "u7a-smoke-pair:claude-code:rep2:edg_off": {
            sessionName: "p-s@u7aclaude",
            window: { startIso: "2026-12-14T12:48:00.000Z", endIso: "2026-12-14T12:49:00.000Z" },
            wallClockMs: 5_000,
            acceptance: { pass: false, exitCode: null, summary: "err" },
            error: "infra_err",
          },
          "u7a-smoke-pair:claude-code:rep2:edg_on": {
            sessionName: "p-s@u7aclaude",
            window: { startIso: "2026-12-14T12:48:30.000Z", endIso: "2026-12-14T12:49:00.000Z" },
            wallClockMs: 4_000,
            acceptance: { pass: true, exitCode: 0, summary: "ok" },
          },
          "u7a-smoke-pair:codex:edg_off": {
            sessionName: "p-s@u7acodex",
            window: { startIso: "2026-12-14T12:40:00.000Z", endIso: "2026-12-14T12:42:00.000Z" },
            wallClockMs: 4_000,
            acceptance: { pass: true, exitCode: 0, summary: "ok" },
          },
          "u7a-smoke-pair:codex:edg_on": {
            sessionName: "p-s@u7acodex",
            window: { startIso: "2026-12-14T12:41:42.000Z", endIso: "2026-12-14T12:42:00.000Z" },
            wallClockMs: 3_000,
            acceptance: { pass: true, exitCode: 0, summary: "ok" },
          },
          "u7a-smoke-pair:pi:edg_off": {
            sessionName: "p-s@u7api",
            window: { startIso: "2026-12-14T12:43:00.000Z", endIso: "2026-12-14T12:46:00.000Z" },
            wallClockMs: 4_000,
            acceptance: { pass: true, exitCode: 0, summary: "ok" },
          },
          "u7a-smoke-pair:pi:edg_on": {
            sessionName: "p-s@u7api",
            window: { startIso: "2026-12-14T12:45:00.000Z", endIso: "2026-12-14T12:46:00.000Z" },
            wallClockMs: 3_000,
            acceptance: { pass: true, exitCode: 0, summary: "ok" },
          },
        },
      }),
      "utf8",
    );
    const errCli = await runPairedEvalCli(
      ["--paired", "--provider", "fake", "--cases-dir", casesDir, "--fixtures", errBundlePath],
      { defaultCasesDir: casesDir, defaultFixtureReposRoot: tmp },
    );
    expect(errCli.exitCode).toBe(1);
    expect(errCli.message).toContain("regret_failed u7a-smoke-pair[claude-code] pass=1/1->0/1 [err:1] R_b=1.00");
    expect(errCli.message).not.toContain("pass=1/2");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("workspaces-crixw (U7g): --runtimes filter, NOT RUN reporting, and exit-2 refusals", () => {
  it("parses valid comma-separated runtime subsets and refuses empty/unknown/malformed inputs", () => {
    expect(parseRuntimesOption(null)).toBeUndefined();
    expect(parseRuntimesOption("claude-code")).toEqual(["claude-code"]);
    expect(parseRuntimesOption("claude-code, pi")).toEqual(["claude-code", "pi"]);
    expect(parseRuntimesOption("pi,claude-code,pi")).toEqual(["pi", "claude-code"]);
    expect(parseRuntimesOption("claude-code,codex,pi")).toEqual(["claude-code", "codex", "pi"]);

    for (const empty of ["", "   "]) {
      expect(() => parseRuntimesOption(empty), `expected empty-list refusal for ${JSON.stringify(empty)}`).toThrow(/--runtimes: empty runtime list/);
    }
    for (const badSeg of [",", "claude-code,", ",pi", "claude-code,,pi"]) {
      expect(() => parseRuntimesOption(badSeg), `expected empty-entry refusal for ${JSON.stringify(badSeg)}`).toThrow(/--runtimes: empty entry in runtime list/);
    }
    for (const unknown of ["bogus", "CLAUDE-CODE", "claude-code,gpt"]) {
      expect(() => parseRuntimesOption(unknown), `expected unknown-runtime refusal for ${JSON.stringify(unknown)}`).toThrow(/--runtimes: unknown runtime/);
    }
  });

  it("excludes unselected runtimes cleanly (zero driver/ledger calls, NOT RUN, never pass or 0 measured tokens) and preserves default when absent", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "u7g-runtimes-"));
    try {
      const casesDir = path.join(tmp, "cases");
      mkdirSync(casesDir, { recursive: true });
      writeFileSync(
        path.join(casesDir, "paired.yaml"),
        [
          "- kind: paired",
          "  id: u7g-filter-case",
          "  name: Three-runtime filter test",
          '  prompt: "Verify project"',
          "  fixtureRepo: repo-a",
          "  runtimes: [claude-code, codex, pi]",
          "  repetitions: 2",
          "  arms:",
          "    - id: edg_off",
          "      includeEdgSkill: false",
          "    - id: edg_on",
          "      includeEdgSkill: true",
          "  acceptance:",
          "    argv: [node, -e, 'process.exit(0)']",
        ].join("\n"),
        "utf8",
      );

      // Bundle deliberately OMITS codex pinned model, codex rollout, and codex arms so any attempt
      // to validate, execute, or measure codex would fail immediately.
      const bundleNoCodex = path.join(tmp, "bundle-no-codex.json");
      writeFileSync(
        bundleNoCodex,
        JSON.stringify({
          pinnedModels: {
            "claude-code": "claude-opus-5-5",
            pi: "omlx/Qwen4-35B-A3B-oQ4e-mtp",
          },
          claudeTranscripts: { "p-s@u7aclaude": path.join(U7A_FIXTURES_DIR, "claude-code-transcript.jsonl") },
          piUsageEntriesJson: path.join(U7A_FIXTURES_DIR, "pi-usage-entries.json"),
          arms: {
            "u7g-filter-case:claude-code:edg_off": {
              sessionName: "p-s@u7aclaude",
              window: { startIso: "2026-12-14T12:48:00.000Z", endIso: "2026-12-14T12:49:00.000Z" },
              wallClockMs: 12_000,
              acceptance: { pass: true, exitCode: 0, summary: "ok" },
            },
            "u7g-filter-case:claude-code:edg_on": {
              sessionName: "p-s@u7aclaude",
              window: { startIso: "2026-12-14T12:48:30.000Z", endIso: "2026-12-14T12:49:00.000Z" },
              wallClockMs: 5_000,
              acceptance: { pass: true, exitCode: 0, summary: "ok" },
            },
            "u7g-filter-case:pi:edg_off": {
              sessionName: "p-s@u7api",
              window: { startIso: "2026-12-14T12:43:00.000Z", endIso: "2026-12-14T12:46:00.000Z" },
              wallClockMs: 10_000,
              acceptance: { pass: true, exitCode: 0, summary: "ok" },
            },
            "u7g-filter-case:pi:edg_on": {
              sessionName: "p-s@u7api",
              window: { startIso: "2026-12-14T12:45:00.000Z", endIso: "2026-12-14T12:46:00.000Z" },
              wallClockMs: 3_000,
              acceptance: { pass: true, exitCode: 0, summary: "ok" },
            },
          },
        }),
        "utf8",
      );

      const cliDefaults = { defaultCasesDir: casesDir, defaultFixtureReposRoot: tmp };

      // 1. Exclusion via `--runtimes claude-code,pi` (and verify `--ceiling-codex 1 --projected-codex 999999` does not refuse excluded codex).
      const outJson = path.join(tmp, "out", "filtered.json");
      const outMd = path.join(tmp, "out", "filtered.md");
      const filtered = await runPairedEvalCli(
        [
          "--paired",
          "--provider", "fake",
          "--cases-dir", casesDir,
          "--fixtures", bundleNoCodex,
          "--runtimes", "claude-code,pi",
          "--ceiling-claude", "60000000",
          "--ceiling-pi", "60000000",
          "--ceiling-codex", "1",
          "--projected-codex", "999999",
          "--out", outJson,
          "--report", outMd,
        ],
        cliDefaults,
      );
      expect(filtered.exitCode, filtered.message).toBe(0);
      expect(filtered.message).toContain("not_run u7g-filter-case[codex] NOT RUN (excluded)");
      expect(filtered.message).not.toContain("u7g-filter-case[codex] pass=");

      const report = JSON.parse(readFileSync(outJson, "utf8")) as PairedEvalReport;
      expect(report.excludedRuntimes).toEqual(["codex"]);
      expect(report.warnings).toContain("runtime_excluded_by_filter:codex");
      expect(report.pairs).toHaveLength(4); // 2 active runtimes x 2 reps; zero codex pairs
      expect(report.pairs.some((p) => p.runtime === "codex")).toBe(false);

      const codexCell = requirePresent(report.cells.find((c) => c.runtime === "codex"));
      expect(codexCell.excluded).toBe(true);
      expect(codexCell.verdict).toBe("not_run");
      expect(codexCell.totalPairs).toBe(0);
      expect(codexCell.validPairs).toBe(0);
      expect(codexCell.passOff).toBe(0);
      expect(codexCell.passOn).toBe(0);
      expect(codexCell.passRateOff).toBeNull();
      expect(codexCell.passRateOn).toBeNull();
      expect(codexCell.regret).toBeNull();
      expect(codexCell.regretOk).toBe(false);
      expect(codexCell.uncachedInputTokens.medianOff).toBeNull();
      expect(codexCell.uncachedInputTokens.medianOn).toBeNull();
      expect(codexCell.outputTokensIncludingReasoning.medianOff).toBeNull();
      expect(codexCell.cacheReadTokens.medianOff).toBeNull();
      expect(codexCell.cacheWriteTokens.medianOff).toBeNull();

      const codexBudget = requirePresent(report.budgets.find((b) => b.runtime === "codex"));
      expect(codexBudget.excluded).toBe(true);
      expect(codexBudget.measuredPhysicalTokens).toBeNull();
      expect(codexBudget.plannedPairs).toBe(0);
      expect(codexBudget.completedPairs).toBe(0);
      expect(codexBudget.stoppedByBudget).toBe(false);

      const ccCell = requirePresent(report.cells.find((c) => c.runtime === "claude-code"));
      expect(ccCell.excluded).toBe(false);
      expect(ccCell.verdict).toBe("promote_candidate");
      const piCell = requirePresent(report.cells.find((c) => c.runtime === "pi"));
      expect(piCell.excluded).toBe(false);
      expect(piCell.verdict).toBe("promote_candidate");
      expect(requirePresent(report.budgets.find((b) => b.runtime === "claude-code")).excluded).toBe(false);
      expect(requirePresent(report.budgets.find((b) => b.runtime === "pi")).excluded).toBe(false);

      const md = readFileSync(outMd, "utf8");
      expect(md).toContain("Excluded Runtimes");
      expect(md).toContain("| `codex` | `not_run` | NOT RUN (excluded) | 1 | NOT RUN | NOT RUN | excluded | n/a |");
      expect(md).toContain("| `u7g-filter-case` | `codex` | NOT RUN (excluded) | n/a | NOT RUN | NOT RUN | NOT RUN | NOT RUN | NOT RUN | NOT RUN | NOT RUN | `not_run` |");

      // 2. `--runtimes=claude-code,pi` equals-syntax works identically.
      const eqFiltered = await runPairedEvalCli(
        ["--paired", "--provider", "fake", "--cases-dir", casesDir, "--fixtures", bundleNoCodex, "--runtimes=claude-code,pi"],
        cliDefaults,
      );
      expect(eqFiltered.exitCode, eqFiltered.message).toBe(0);
      expect(requirePresent(eqFiltered.report).excludedRuntimes).toEqual(["codex"]);

      // 3. Refusals with exit 2 for unknown, empty, trailing-comma, missing-value, and duplicate --runtimes flags.
      const refusalCases: readonly (readonly string[])[] = [
        ["--paired", "--provider", "fake", "--cases-dir", casesDir, "--fixtures", bundleNoCodex, "--runtimes"],
        ["--paired", "--provider", "fake", "--cases-dir", casesDir, "--fixtures", bundleNoCodex, "--runtimes", ""],
        ["--paired", "--provider", "fake", "--cases-dir", casesDir, "--fixtures", bundleNoCodex, "--runtimes", "   "],
        ["--paired", "--provider", "fake", "--cases-dir", casesDir, "--fixtures", bundleNoCodex, "--runtimes", "claude-code,"],
        ["--paired", "--provider", "fake", "--cases-dir", casesDir, "--fixtures", bundleNoCodex, "--runtimes", "bogus"],
        ["--paired", "--provider", "fake", "--cases-dir", casesDir, "--fixtures", bundleNoCodex, "--runtimes", "claude-code,bogus"],
        ["--paired", "--provider", "fake", "--cases-dir", casesDir, "--fixtures", bundleNoCodex, "--runtimes="],
        ["--paired", "--provider", "fake", "--cases-dir", casesDir, "--fixtures", bundleNoCodex, "--runtimes=bogus"],
        ["--paired", "--provider", "fake", "--cases-dir", casesDir, "--fixtures", bundleNoCodex, "--runtimes", "claude-code", "--runtimes", "pi"],
      ];
      for (const badArgv of refusalCases) {
        const res = await runPairedEvalCli(badArgv, cliDefaults);
        expect(res.exitCode, `expected exit 2 for ${JSON.stringify(badArgv)}, got ${String(res.exitCode)}: ${res.message}`).toBe(2);
        expect(res.report).toBeNull();
        expect(res.message).toContain("[REFUSED]");
        expect(res.message).toContain("--runtimes");
      }

      // 4. Default unchanged when --runtimes is absent: demands codex pinned model (since bundleNoCodex omitted codex).
      const defaultNeedsAll = await runPairedEvalCli(
        ["--paired", "--provider", "fake", "--cases-dir", casesDir, "--fixtures", bundleNoCodex],
        cliDefaults,
      );
      expect(defaultNeedsAll.exitCode).toBe(2);
      expect(defaultNeedsAll.message).toContain('missing pinned model for runtime "codex"');

      // 5. Direct runner API pins: never calls driver/ledger for excluded runtime; refuses empty/unknown includedRuntimes.
      const seenDriverRuntimes: string[] = [];
      const seenLedgerRuntimes: string[] = [];
      const spyDriver: PairedArmDriver = {
        name: "spy-driver",
        executeArm(req) {
          seenDriverRuntimes.push(req.runtime);
          return Promise.resolve({
            seat: { runtime: req.runtime, sessionName: `${req.runtime}-${req.arm.id}-${String(req.repetition)}` },
            window: { startIso: "2026-12-14T12:00:00.000Z", endIso: "2026-12-14T12:01:00.000Z" },
            wallClockMs: 500,
            acceptance: { pass: true, exitCode: 0, summary: "ok" },
            graphFacts: null,
            error: null,
          });
        },
      };
      const spyLedger: TaskTokenLedger = {
        measure(seat) {
          seenLedgerRuntimes.push(seat.runtime);
          return Promise.resolve({
            uncachedInputTokens: 100,
            outputTokensIncludingReasoning: 50,
            cacheReadTokens: 1_000,
            cacheWriteTokens: 100,
            costTotalUsd: null,
            turns: 1,
            source: "spy",
            model: seat.runtime === "pi" ? "ollamacloud/glm-5.2" : "claude-opus-5-5",
            warnings: [],
          });
        },
      };
      const directCase = samplePairedCase({ runtimes: ["claude-code", "codex", "pi"], repetitions: 1 });
      const directFiltered = await runPairedEvals({
        cases: [directCase],
        driver: spyDriver,
        ledger: spyLedger,
        pinnedModels: { "claude-code": "claude-opus-5-5", pi: "ollamacloud/glm-5.2" },
        includedRuntimes: ["claude-code", "pi"],
      });
      expect(seenDriverRuntimes).toEqual(["claude-code", "claude-code", "pi", "pi"]);
      expect(seenLedgerRuntimes).toEqual(["claude-code", "claude-code", "pi", "pi"]);
      expect(directFiltered.excludedRuntimes).toEqual(["codex"]);

      // Direct default (omitting includedRuntimes) runs all 3 runtimes.
      seenDriverRuntimes.length = 0;
      const directDefault = await runPairedEvals({
        cases: [directCase],
        driver: spyDriver,
        ledger: {
          measure(seat) {
            return Promise.resolve({
              uncachedInputTokens: 100,
              outputTokensIncludingReasoning: 50,
              cacheReadTokens: 1_000,
              cacheWriteTokens: 100,
              costTotalUsd: null,
              turns: 1,
              source: "spy",
              model: seat.runtime === "codex" ? "gpt-6.1-terra" : seat.runtime === "pi" ? "ollamacloud/glm-5.2" : "claude-opus-5-5",
              warnings: [],
            });
          },
        },
        pinnedModels: { "claude-code": "claude-opus-5-5", codex: "gpt-6.1-terra", pi: "ollamacloud/glm-5.2" },
      });
      expect(seenDriverRuntimes).toEqual(["claude-code", "claude-code", "codex", "codex", "pi", "pi"]);
      expect(directDefault.excludedRuntimes).toEqual([]);

      await expect(
        runPairedEvals({
          cases: [directCase],
          driver: spyDriver,
          ledger: spyLedger,
          pinnedModels: { "claude-code": "claude-opus-5-5" },
          includedRuntimes: [],
        }),
      ).rejects.toThrow(/includedRuntimes must be a non-empty list/);

      await expect(
        runPairedEvals({
          cases: [directCase],
          driver: spyDriver,
          ledger: spyLedger,
          pinnedModels: { "claude-code": "claude-opus-5-5" },
          includedRuntimes: ["bogus"],
        }),
      ).rejects.toThrow(/unknown runtime "bogus"/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
