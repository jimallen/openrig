/**
 * workspaces-q0ygw.8 (Part A): RED-first tests for the `code_mode` axis in U7 paired eval fixtures,
 * schema validator, runner, budget preflight, fake/rig drivers, Markdown report, and CLI `--code-mode`.
 */
import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadPairedEvalCasesFromDir } from "./helpers/eval-cases.js";
import {
  validatePairedEvalCase,
  type PairedEvalCase,
} from "./helpers/eval-paired-schema.js";
import {
  assertPairedBudgetPreflight,
  PairedBudgetRefusalError,
  runPairedEvals,
} from "./helpers/eval-paired-runner.js";
import {
  FakePairedArmDriver,
  fakePairedArmKey,
  type FakePairedArmFixture,
} from "./helpers/eval-paired-fake-driver.js";
import {
  buildPairedScratchRigName,
  buildPairedScratchRigYaml,
  MAX_PAIRED_RIG_NAME_LEN,
  RigPairedArmDriver,
  runtimeSupportsPairedCodeMode,
  UnsupportedPairedCodeModeError,
} from "./helpers/eval-paired-rig-driver.js";
import { renderPairedMarkdownReport } from "./helpers/eval-paired-report.js";
import { parseCodeModeOption, runPairedEvalCli } from "./helpers/eval-paired-cli.js";
import type { TaskTokenLedger, TaskTokenMeasurement, TaskTokenSeatRef, TaskTokenWindow } from "./helpers/eval-ledger.js";
import { must } from "./helpers/must.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const PAIRED_CASES_DIR = path.join(REPO_ROOT, "packages/test-system/evals/cases/paired");
const PAIRED_FIXTURES_ROOT = path.join(REPO_ROOT, "packages/test-system/evals/fixtures/paired-repos");
const USAGE_FIXTURES_DIR = path.join(REPO_ROOT, "packages/test-system/evals/fixtures/usage");

function baseRawCase(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "paired",
    id: "cm-axis-case",
    name: "Code Mode Axis Case",
    prompt: "Build and verify the workspace cleanly.",
    fixtureRepo: "edg-green-chain",
    runtimes: ["claude-code", "codex"],
    repetitions: 2,
    arms: [
      { id: "edg_off", includeEdgSkill: false },
      { id: "edg_on", includeEdgSkill: true },
    ],
    acceptance: {
      argv: ["node", "-e", "process.exit(0)"],
      timeoutMs: 10_000,
      expectExitCode: 0,
      expectFiles: [],
    },
    ...overrides,
  };
}

function makeMeasurement(
  uncached: number,
  output: number,
  cacheRead: number,
  cacheWrite: number,
  turns: number,
  model = "claude-opus-5-5",
): TaskTokenMeasurement {
  return {
    uncachedInputTokens: uncached,
    outputTokensIncludingReasoning: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    costTotalUsd: null,
    turns,
    model,
    source: "fake",
    warnings: [],
  };
}

describe("workspaces-q0ygw.8 Part A: code_mode axis in U7 paired evals", () => {
  it("schema: defaults omitted codeModes to [false], accepts [false, true], and refuses invalid or duplicate codeModes loudly", () => {
    const omitted = validatePairedEvalCase(baseRawCase());
    expect(omitted.ok).toBe(true);
    if (omitted.ok) {
      expect(omitted.case.codeModes).toEqual([false]);
    }

    const both = validatePairedEvalCase(baseRawCase({ codeModes: [false, true] }));
    expect(both.ok).toBe(true);
    if (both.ok) {
      expect(both.case.codeModes).toEqual([false, true]);
    }

    const empty = validatePairedEvalCase(baseRawCase({ codeModes: [] }));
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.errors.map((e) => e.code)).toContain("CODE_MODES_INVALID");

    const nonBool = validatePairedEvalCase(baseRawCase({ codeModes: ["on"] }));
    expect(nonBool.ok).toBe(false);
    if (!nonBool.ok) expect(nonBool.errors.map((e) => e.code)).toContain("CODE_MODES_INVALID");

    const dup = validatePairedEvalCase(baseRawCase({ codeModes: [true, true] }));
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.errors.map((e) => e.code)).toContain("CODE_MODE_DUPLICATE");
  });

  it("checked-in edg-tasks.yaml declares codeModes: [false, true] on all 6 paired tasks (5 U7 + the q0ygw.1.8 graph case)", () => {
    const loaded = loadPairedEvalCasesFromDir(PAIRED_CASES_DIR);
    expect(loaded.errors).toEqual([]);
    expect(loaded.cases).toHaveLength(6);
    for (const c of loaded.cases) {
      expect(c.codeModes, c.id).toEqual([false, true]);
    }
  });

  it("runner & budget preflight: doubles plannedPairs/cells for codeModes [false, true], passes codeMode to driver, and honors includedCodeModes exclusion", async () => {
    const parsed = validatePairedEvalCase(baseRawCase({ runtimes: ["claude-code"], repetitions: 1, codeModes: [false, true] }));
    expect(parsed.ok).toBe(true);
    const evalCase: PairedEvalCase = parsed.ok ? parsed.case : (() => { throw new Error("unreachable"); })();

    // 1 rep x 2 codeModes = 2 planned pairs = 4 runs. Projected 1000/run = 4000 > ceiling 3000 -> MUST refuse!
    expect(() =>
      assertPairedBudgetPreflight(
        [evalCase],
        {
          ceilingTokensByRuntime: { "claude-code": 3_000 },
          projectedTokensPerRunByRuntime: { "claude-code": 1_000 },
        },
      ),
    ).toThrow(PairedBudgetRefusalError);

    // Filtering to includedCodeModes = [false] halves plannedPairs to 1 (2 runs = 2000 <= 3000) -> MUST pass!
    const filteredPreflight = assertPairedBudgetPreflight(
      [evalCase],
      {
        ceilingTokensByRuntime: { "claude-code": 3_000 },
        projectedTokensPerRunByRuntime: { "claude-code": 1_000 },
      },
      undefined,
      new Set([false]),
    );
    expect(filteredPreflight.get("claude-code")?.plannedPairs).toBe(1);

    const win: TaskTokenWindow = { startIso: "2026-12-15T00:00:00.000Z", endIso: "2026-12-15T00:01:00.000Z" };
    const fixtures: Record<string, FakePairedArmFixture> = {
      [fakePairedArmKey("cm-axis-case", "claude-code", "edg_off", undefined, false)]: {
        sessionName: "cm-off-edg-off",
        window: win,
        wallClockMs: 10_000,
        acceptance: { pass: true, exitCode: 0, summary: "ok" },
      },
      [fakePairedArmKey("cm-axis-case", "claude-code", "edg_on", undefined, false)]: {
        sessionName: "cm-off-edg-on",
        window: win,
        wallClockMs: 6_000,
        acceptance: { pass: true, exitCode: 0, summary: "ok" },
        graphFacts: { graphRuns: 1, certifiedBypasses: 2, guardMissHalts: 0, graphResumes: 0 },
      },
      [fakePairedArmKey("cm-axis-case", "claude-code", "edg_off", undefined, true)]: {
        sessionName: "cm-on-edg-off",
        window: win,
        wallClockMs: 5_000,
        acceptance: { pass: true, exitCode: 0, summary: "ok" },
      },
      [fakePairedArmKey("cm-axis-case", "claude-code", "edg_on", undefined, true)]: {
        sessionName: "cm-on-edg-on",
        window: win,
        wallClockMs: 3_000,
        acceptance: { pass: true, exitCode: 0, summary: "ok" },
        graphFacts: { graphRuns: 1, certifiedBypasses: 2, guardMissHalts: 0, graphResumes: 0 },
      },
    };

    const bySession: Record<string, TaskTokenMeasurement> = {
      "cm-off-edg-off": makeMeasurement(2000, 800, 400, 100, 10),
      "cm-off-edg-on": makeMeasurement(1200, 500, 300, 50, 6),
      "cm-on-edg-off": makeMeasurement(900, 400, 200, 50, 4),
      "cm-on-edg-on": makeMeasurement(500, 250, 150, 25, 2),
    };
    const ledger: TaskTokenLedger = {
      measure: (seat: TaskTokenSeatRef) => Promise.resolve(must(bySession[seat.sessionName])),
    };

    const driverBoth = new FakePairedArmDriver(fixtures);
    const reportBoth = await runPairedEvals({
      cases: [evalCase],
      driver: driverBoth,
      ledger,
      pinnedModels: { "claude-code": "claude-opus-5-5" },
      nowIso: () => "2026-12-15T16:30:00.000Z",
    });

    expect(reportBoth.cells).toHaveLength(2);
    expect(reportBoth.cells.map((c) => c.codeMode)).toEqual([false, true]);
    expect(reportBoth.pairs).toHaveLength(2);
    expect(reportBoth.pairs.map((p) => p.codeMode)).toEqual([false, true]);
    expect(driverBoth.executedOrder.map((e) => e.codeMode)).toEqual([false, false, true, true]);

    const md = renderPairedMarkdownReport(reportBoth);
    expect(md).toContain("| Code Mode |");
    expect(md).toContain("## Code Mode Comparison (`off` vs `on`)");
    expect(md).toContain("`off`");
    expect(md).toContain("`on`");

    // Excluded codeMode: includedCodeModes = [false] launches ONLY codeMode=false arms and marks codeMode=true as not_run.
    const driverOffOnly = new FakePairedArmDriver(fixtures);
    const reportOffOnly = await runPairedEvals({
      cases: [evalCase],
      driver: driverOffOnly,
      ledger,
      pinnedModels: { "claude-code": "claude-opus-5-5" },
      includedCodeModes: [false],
      nowIso: () => "2026-12-15T16:30:00.000Z",
    });

    expect(driverOffOnly.executedOrder.every((e) => e.codeMode === false)).toBe(true);
    expect(driverOffOnly.executedOrder).toHaveLength(2);
    expect(reportOffOnly.excludedCodeModes).toEqual([true]);
    expect(reportOffOnly.warnings).toContain("code_mode_excluded_by_filter:on");
    expect(reportOffOnly.cells).toHaveLength(2);
    expect(reportOffOnly.cells[0]?.excluded).toBe(false);
    expect(reportOffOnly.cells[0]?.codeMode).toBe(false);
    expect(reportOffOnly.cells[1]?.excluded).toBe(true);
    expect(reportOffOnly.cells[1]?.codeMode).toBe(true);
    expect(reportOffOnly.cells[1]?.verdict).toBe("not_run");
  });

  it("FakePairedArmDriver: codeMode=true requires explicit code_mode_on fixture key (no silent fallback to legacy/off key)", async () => {
    const parsed = validatePairedEvalCase(baseRawCase({ runtimes: ["claude-code"], repetitions: 1, codeModes: [true] }));
    expect(parsed.ok).toBe(true);
    const evalCase = parsed.ok ? parsed.case : (() => { throw new Error("unreachable"); })();
    const win: TaskTokenWindow = { startIso: "2026-12-15T00:00:00.000Z", endIso: "2026-12-15T00:01:00.000Z" };

    // Only legacy (off) keys exist — codeMode=true MUST fail loudly, not silently reuse them!
    const driver = new FakePairedArmDriver({
      "cm-axis-case:claude-code:edg_off": {
        sessionName: "s-off",
        window: win,
        wallClockMs: 1000,
        acceptance: { pass: true, exitCode: 0, summary: "ok" },
      },
      "cm-axis-case:claude-code:edg_on": {
        sessionName: "s-on",
        window: win,
        wallClockMs: 1000,
        acceptance: { pass: true, exitCode: 0, summary: "ok" },
      },
    });
    const ledger: TaskTokenLedger = {
      measure: () => Promise.resolve(makeMeasurement(100, 50, 0, 0, 1)),
    };
    const report = await runPairedEvals({
      cases: [evalCase],
      driver,
      ledger,
      pinnedModels: { "claude-code": "claude-opus-5-5" },
    });
    expect(report.pairs[0]?.edgOff.error).toContain("code_mode_on");
    expect(report.pairs[0]?.edgOn.error).toContain("code_mode_on");
  });

  it("RigPairedArmDriver helpers: emits code_mode: true in rig.yaml and collision-free -cm-r<n> rig name", () => {
    const offName = buildPairedScratchRigName("edg-multi-pkg-verify", "edg_on", 2, false);
    const onName = buildPairedScratchRigName("edg-multi-pkg-verify", "edg_on", 2, true);
    expect(offName).not.toBe(onName);
    expect(onName).toContain("-cm-r2");
    expect(onName.length).toBeLessThanOrEqual(MAX_PAIRED_RIG_NAME_LEN);

    const longName = buildPairedScratchRigName("very-long-case-name-for-code-mode-paired-eval-check", "edg_off", 3, true);
    expect(longName.length).toBeLessThanOrEqual(MAX_PAIRED_RIG_NAME_LEN);
    expect(longName.endsWith("-edg_off-cm-r3")).toBe(true);

    const claudeHome = path.join(os.tmpdir(), "eval-claude-home-q0ygw8");
    const yamlOff = buildPairedScratchRigYaml({
      rigName: offName,
      workspaceDir: "/tmp/ws",
      runtime: "claude-code",
      pinnedModel: "claude-opus-5-5",
      includeEdgSkill: true,
      edgSkillRef: "skills/edg",
      claudeConfigDir: claudeHome,
      codeMode: false,
    });
    expect(yamlOff).not.toContain("code_mode:");

    const yamlOn = buildPairedScratchRigYaml({
      rigName: onName,
      workspaceDir: "/tmp/ws",
      runtime: "claude-code",
      pinnedModel: "claude-opus-5-5",
      includeEdgSkill: true,
      edgSkillRef: "skills/edg",
      claudeConfigDir: claudeHome,
      codeMode: true,
    });
    expect(yamlOn).toContain("code_mode: true");

    // F3: test ALL runtimes declared in checked-in edg-tasks.yaml (claude-code, codex, pi).
    for (const rt of ["claude-code", "codex", "pi"] as const) {
      const offYaml = buildPairedScratchRigYaml({
        rigName: buildPairedScratchRigName("edg-green-chain", "edg_off", 1, false),
        workspaceDir: "/tmp/ws",
        runtime: rt,
        pinnedModel: "test-model",
        includeEdgSkill: false,
        edgSkillRef: "skills/edg",
        ...(rt === "claude-code" ? { claudeConfigDir: claudeHome } : {}),
        codeMode: false,
      });
      expect(offYaml).not.toContain("code_mode:");

      if (runtimeSupportsPairedCodeMode(rt)) {
        const onYaml = buildPairedScratchRigYaml({
          rigName: buildPairedScratchRigName("edg-green-chain", "edg_on", 1, true),
          workspaceDir: "/tmp/ws",
          runtime: rt,
          pinnedModel: "test-model",
          includeEdgSkill: true,
          edgSkillRef: "skills/edg",
          ...(rt === "claude-code" ? { claudeConfigDir: claudeHome } : {}),
          codeMode: true,
        });
        expect(onYaml).toContain("code_mode: true");
      } else {
        expect(() =>
          buildPairedScratchRigYaml({
            rigName: buildPairedScratchRigName("edg-green-chain", "edg_on", 1, true),
            workspaceDir: "/tmp/ws",
            runtime: rt,
            pinnedModel: "test-model",
            includeEdgSkill: true,
            edgSkillRef: "skills/edg",
            codeMode: true,
          }),
        ).toThrow(UnsupportedPairedCodeModeError);
      }
    }
  });

  it("F3: runner skips unsupported (runtime, codeMode=true) cells cleanly via driver.supportsCodeMode with zero launches and accurate budget", async () => {
    const parsed = validatePairedEvalCase(baseRawCase({ runtimes: ["claude-code", "codex", "pi"], repetitions: 1, codeModes: [false, true] }));
    expect(parsed.ok).toBe(true);
    const evalCase = parsed.ok ? parsed.case : (() => { throw new Error("unreachable"); })();

    const rigDriver = new RigPairedArmDriver({ fixtureReposRoot: PAIRED_FIXTURES_ROOT });
    expect(rigDriver.supportsCodeMode("claude-code")).toBe(runtimeSupportsPairedCodeMode("claude-code"));
    expect(rigDriver.supportsCodeMode("codex")).toBe(runtimeSupportsPairedCodeMode("codex"));
    expect(rigDriver.supportsCodeMode("pi")).toBe(runtimeSupportsPairedCodeMode("pi"));

    // Simulate a driver where only claude-code supports codeMode=true (exact release-7 state).
    const win: TaskTokenWindow = { startIso: "2026-12-15T00:00:00.000Z", endIso: "2026-12-15T00:01:00.000Z" };
    const baseFixtures: Record<string, FakePairedArmFixture> = {};
    for (const rt of ["claude-code", "codex", "pi"] as const) {
      baseFixtures[fakePairedArmKey("cm-axis-case", rt, "edg_off", undefined, false)] = {
        sessionName: `s-${rt}-off`,
        window: win,
        wallClockMs: 1_000,
        acceptance: { pass: true, exitCode: 0, summary: "ok" },
      };
      baseFixtures[fakePairedArmKey("cm-axis-case", rt, "edg_on", undefined, false)] = {
        sessionName: `s-${rt}-on`,
        window: win,
        wallClockMs: 800,
        acceptance: { pass: true, exitCode: 0, summary: "ok" },
      };
    }
    baseFixtures[fakePairedArmKey("cm-axis-case", "claude-code", "edg_off", undefined, true)] = {
      sessionName: "s-claude-cm-off",
      window: win,
      wallClockMs: 700,
      acceptance: { pass: true, exitCode: 0, summary: "ok" },
    };
    baseFixtures[fakePairedArmKey("cm-axis-case", "claude-code", "edg_on", undefined, true)] = {
      sessionName: "s-claude-cm-on",
      window: win,
      wallClockMs: 500,
      acceptance: { pass: true, exitCode: 0, summary: "ok" },
    };

    const inner = new FakePairedArmDriver(baseFixtures);
    const gatedDriver = {
      name: "gated-fake",
      supportsCodeMode: (rt: "claude-code" | "codex" | "pi") => rt === "claude-code",
      executeArm: (req: Parameters<FakePairedArmDriver["executeArm"]>[0]) => inner.executeArm(req),
    };
    const ledger: TaskTokenLedger = {
      measure: (seat) =>
        Promise.resolve(
          makeMeasurement(
            100,
            50,
            0,
            0,
            1,
            seat.runtime === "claude-code" ? "m-claude" : seat.runtime === "codex" ? "m-codex" : "m-pi",
          ),
        ),
    };

    const report = await runPairedEvals({
      cases: [evalCase],
      driver: gatedDriver,
      ledger,
      pinnedModels: { "claude-code": "m-claude", codex: "m-codex", pi: "m-pi" },
    });

    // Zero launches for unsupported (codex, true) and (pi, true); 4 pairs total (2 claude + 1 codex + 1 pi).
    expect(inner.executedOrder.some((e) => e.codeMode && e.runtime !== "claude-code")).toBe(false);
    expect(report.pairs).toHaveLength(4);
    expect(report.budgets.find((b) => b.runtime === "claude-code")?.plannedPairs).toBe(2);
    expect(report.budgets.find((b) => b.runtime === "codex")?.plannedPairs).toBe(1);
    expect(report.budgets.find((b) => b.runtime === "pi")?.plannedPairs).toBe(1);
    expect(report.cells.find((c) => c.runtime === "codex" && c.codeMode)?.verdict).toBe("not_run");
    expect(report.cells.find((c) => c.runtime === "pi" && c.codeMode)?.verdict).toBe("not_run");
    expect(report.warnings).toContain("code_mode_unsupported_for_runtime:codex");
    expect(report.warnings).toContain("code_mode_unsupported_for_runtime:pi");
  });

  it("CLI --code-mode parser accepts off|on|both and refuses invalid/empty/duplicate values with exit code 2", async () => {
    expect(parseCodeModeOption(null)).toBeUndefined();
    expect(parseCodeModeOption("off")).toEqual([false]);
    expect(parseCodeModeOption("on")).toEqual([true]);
    expect(parseCodeModeOption("both")).toEqual([false, true]);
    expect(() => parseCodeModeOption("")).toThrow(/--code-mode/);
    expect(() => parseCodeModeOption("maybe")).toThrow(/--code-mode/);

    const badRes = await runPairedEvalCli(
      ["--paired", "--provider", "fake", "--code-mode", "invalid"],
      { defaultCasesDir: PAIRED_CASES_DIR, defaultFixtureReposRoot: PAIRED_FIXTURES_ROOT },
    );
    expect(badRes.exitCode).toBe(2);
    expect(badRes.message).toContain("--code-mode");

    const dupRes = await runPairedEvalCli(
      ["--paired", "--provider", "fake", "--code-mode", "off", "--code-mode", "on"],
      { defaultCasesDir: PAIRED_CASES_DIR, defaultFixtureReposRoot: PAIRED_FIXTURES_ROOT },
    );
    expect(dupRes.exitCode).toBe(2);
    expect(dupRes.message).toContain("more than once");

    // End-to-end --code-mode off filter against checked-in edg-tasks.yaml (claude-code only: 6 active + 6 not_run cells).
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "q0ygw8-cli-cm-"));
    try {
      const loaded = loadPairedEvalCasesFromDir(PAIRED_CASES_DIR);
      const arms: Record<string, unknown> = {};
      for (const c of loaded.cases) {
        arms[`${c.id}:claude-code:edg_off`] = {
          sessionName: "p-s@u7aclaude",
          window: { startIso: "2026-12-14T12:48:00.000Z", endIso: "2026-12-14T12:49:00.000Z" },
          wallClockMs: 5_000,
          acceptance: { pass: true, exitCode: 0, summary: "ok" },
        };
        arms[`${c.id}:claude-code:edg_on`] = {
          sessionName: "p-s@u7aclaude",
          window: { startIso: "2026-12-14T12:48:30.000Z", endIso: "2026-12-14T12:49:00.000Z" },
          wallClockMs: 3_000,
          acceptance: { pass: true, exitCode: 0, summary: "ok" },
        };
      }
      const fixturesPath = path.join(tmpRoot, "bundle.json");
      mkdirSync(tmpRoot, { recursive: true });
      writeFileSync(
        fixturesPath,
        JSON.stringify({
          pinnedModels: { "claude-code": "claude-opus-5-5" },
          claudeTranscripts: { "p-s@u7aclaude": path.join(USAGE_FIXTURES_DIR, "claude-code-transcript.jsonl") },
          arms,
        }),
        "utf8",
      );
      const cliRes = await runPairedEvalCli(
        [
          "--paired",
          "--provider",
          "fake",
          "--runtimes",
          "claude-code",
          "--code-mode",
          "off",
          "--fixtures",
          fixturesPath,
        ],
        { defaultCasesDir: PAIRED_CASES_DIR, defaultFixtureReposRoot: PAIRED_FIXTURES_ROOT },
      );
      expect(cliRes.exitCode, cliRes.message).toBe(0);
      expect(must(cliRes.report).cells.filter((c) => c.runtime === "claude-code" && !c.codeMode && !c.excluded)).toHaveLength(6);
      expect(must(cliRes.report).cells.filter((c) => c.runtime === "claude-code" && c.codeMode && c.excluded)).toHaveLength(6);
      expect(existsSync(fixturesPath)).toBe(true);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
