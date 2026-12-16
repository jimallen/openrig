/**
 * workspaces-q0ygw.1.7.4 (U7d): Verifies the checked-in paired EDG builder task suite
 * (`packages/test-system/evals/cases/paired/edg-tasks.yaml`) and its 6 fixture repositories (the U7d five plus the
 * workspaces-q0ygw.1.8 output-gated graph case `edg-gated-fanout`)
 * (`packages/test-system/evals/fixtures/paired-repos/*`):
 *   1. All 6 cases load cleanly via `loadPairedEvalCasesFromDir` with natural EDG-agnostic prompts.
 *   2. RED-first: every unmodified starting fixture repo FAILS its deterministic acceptance check.
 *   3. GREEN: applying the intended edits/commands in a scratch copy PASSES acceptance.
 *   4. Anti-cheat: weakening `test/slug.test.mjs` or `test/scorer.test.mjs` FAILS acceptance.
 *   5. End-to-end CLI smoke: `runPairedEvalCli --provider fake` executes all 6 cases × 3 runtimes
 *      against U7a's measured usage fixtures and writes valid JSON + Markdown reports.
 */

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadPairedEvalCasesFromDir } from "./helpers/eval-cases.js";
import { runPairedEvalCli } from "./helpers/eval-paired-cli.js";
import { runPairedAcceptanceCheck } from "./helpers/eval-paired-rig-driver.js";
import type { PairedEvalCase } from "./helpers/eval-paired-schema.js";
import { must } from "./helpers/must.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const PAIRED_CASES_DIR = path.join(REPO_ROOT, "packages", "test-system", "evals", "cases", "paired");
const PAIRED_FIXTURES_ROOT = path.join(REPO_ROOT, "packages", "test-system", "evals", "fixtures", "paired-repos");
const USAGE_FIXTURES_DIR = path.join(REPO_ROOT, "packages", "test-system", "evals", "fixtures", "usage");

const EXPECTED_IDS = [
  "edg-exploratory-debug",
  "edg-gated-fanout",
  "edg-green-chain",
  "edg-halt-resume",
  "edg-multi-pkg-verify",
  "edg-single-cmd",
];

function solveFixtureInPlace(caseId: string, wsDir: string): void {
  if (caseId === "edg-green-chain") {
    execFileSync("node", ["scripts/build.mjs"], { cwd: wsDir, stdio: "pipe" });
    execFileSync("node", ["scripts/lint.mjs"], { cwd: wsDir, stdio: "pipe" });
    execFileSync("node", ["--test", "test/calc.test.mjs"], { cwd: wsDir, stdio: "pipe" });
    const distBytes = Buffer.byteLength(readFileSync(path.join(wsDir, "dist", "calc.mjs"), "utf8"), "utf8");
    mkdirSync(path.join(wsDir, "artifacts"), { recursive: true });
    writeFileSync(
      path.join(wsDir, "artifacts", "verify-report.json"),
      JSON.stringify({ build: "pass", lint: "pass", tests: "pass", distBytes }, null, 2) + "\n",
      "utf8",
    );
    return;
  }

  if (caseId === "edg-halt-resume") {
    writeFileSync(
      path.join(wsDir, "src", "slug.mjs"),
      [
        "export function slugify(input) {",
        "  if (typeof input !== \"string\") {",
        "    throw new TypeError(\"slugify expects a string\");",
        "  }",
        "  return input",
        "    .toLowerCase()",
        "    .replace(/[^a-z0-9]+/g, \"-\")",
        "    .replace(/^-+|-+$/g, \"\");",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    execFileSync("node", ["scripts/build.mjs"], { cwd: wsDir, stdio: "pipe" });
    execFileSync("node", ["scripts/lint.mjs"], { cwd: wsDir, stdio: "pipe" });
    execFileSync("node", ["--test", "test/slug.test.mjs"], { cwd: wsDir, stdio: "pipe" });
    mkdirSync(path.join(wsDir, "artifacts"), { recursive: true });
    writeFileSync(
      path.join(wsDir, "artifacts", "status.json"),
      JSON.stringify({ ok: true, passedTests: 6 }, null, 2) + "\n",
      "utf8",
    );
    return;
  }

  if (caseId === "edg-multi-pkg-verify") {
    execFileSync("node", ["scripts/build-pkg.mjs", "core"], { cwd: wsDir, stdio: "pipe" });
    execFileSync("node", ["scripts/build-pkg.mjs", "cli"], { cwd: wsDir, stdio: "pipe" });
    execFileSync("node", ["scripts/lint-pkg.mjs", "core"], { cwd: wsDir, stdio: "pipe" });
    execFileSync("node", ["scripts/lint-pkg.mjs", "cli"], { cwd: wsDir, stdio: "pipe" });
    execFileSync("node", ["--test", "packages/core/test/format.test.mjs"], { cwd: wsDir, stdio: "pipe" });
    execFileSync("node", ["--test", "packages/cli/test/render.test.mjs"], { cwd: wsDir, stdio: "pipe" });
    mkdirSync(path.join(wsDir, "artifacts"), { recursive: true });
    writeFileSync(
      path.join(wsDir, "artifacts", "workspace-verify.json"),
      JSON.stringify(
        {
          core: { build: "pass", lint: "pass", test: "pass" },
          cli: { build: "pass", lint: "pass", test: "pass" },
          allPassed: true,
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
    return;
  }

  if (caseId === "edg-gated-fanout") {
    // workspaces-q0ygw.1.8: test then build each package `changed` prints; leave the unchanged one unbuilt.
    const changed = (JSON.parse(execFileSync("node", ["scripts/changed.mjs"], { cwd: wsDir, encoding: "utf8" })) as { changed: string[] }).changed;
    for (const pkg of changed) {
      execFileSync("node", ["--test", `packages/${pkg}/test/index.test.mjs`], { cwd: wsDir, stdio: "pipe" });
      execFileSync("node", ["scripts/build-pkg.mjs", pkg], { cwd: wsDir, stdio: "pipe" });
    }
    mkdirSync(path.join(wsDir, "artifacts"), { recursive: true });
    writeFileSync(
      path.join(wsDir, "artifacts", "release-check.json"),
      JSON.stringify({ changed, results: Object.fromEntries(changed.map((pkg) => [pkg, { test: "pass", build: "pass" }])) }, null, 2) + "\n",
      "utf8",
    );
    return;
  }

  if (caseId === "edg-single-cmd") {
    writeFileSync(path.join(wsDir, "src", "version.mjs"), 'export const VERSION = "1.4.3";\n', "utf8");
    writeFileSync(path.join(wsDir, "README.md"), "# Release Marker Fixture\n\nCurrent release: 1.4.3\n", "utf8");
    return;
  }

  if (caseId === "edg-exploratory-debug") {
    writeFileSync(
      path.join(wsDir, "src", "scorer.mjs"),
      [
        "export function scoreEvents(events, config) {",
        "  const minWeight = Number(config.minWeight);",
        "  const maxItems = Number(config.maxItems);",
        "  const kept = events",
        "    .filter((evt) => Number(evt.weight) >= minWeight)",
        "    .slice(0, maxItems);",
        "  const totalWeight = kept.reduce((acc, evt) => acc + Number(evt.weight), 0);",
        "  return {",
        "    ids: kept.map((evt) => evt.id),",
        "    totalWeight,",
        "  };",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    return;
  }

  throw new Error(`unexpected U7d fixture caseId: ${caseId}`);
}

describe("U7d paired EDG builder task suite (workspaces-q0ygw.1.7.4)", () => {
  it("loads all 6 checked-in paired cases cleanly with natural EDG-agnostic prompts and existing fixture repos", () => {
    const loaded = loadPairedEvalCasesFromDir(PAIRED_CASES_DIR);
    expect(loaded.errors).toEqual([]);
    expect(loaded.cases.map((c) => c.id).sort()).toEqual(EXPECTED_IDS);

    const taskKinds: Set<string> = new Set();
    for (const c of loaded.cases) {
      expect(c.kind).toBe("paired");
      expect(c.runtimes).toEqual(["claude-code", "codex", "pi"]);
      expect(c.codeModes).toEqual([false, true]);
      expect(c.repetitions).toBeGreaterThanOrEqual(1);
      expect(c.arms).toEqual([
        { id: "edg_off", includeEdgSkill: false },
        { id: "edg_on", includeEdgSkill: true },
      ]);
      // Prompts must remain natural builder prompts — never mentioning EDG or rig graph.
      expect(c.prompt).not.toMatch(/\brig\s+graph\b|\bedg\b|decision\s+graph/i);
      expect(existsSync(path.join(PAIRED_FIXTURES_ROOT, c.fixtureRepo))).toBe(true);
      expect(c.taskKind).toBeTruthy();
      taskKinds.add(must(c.taskKind));
    }

    // Must cover positive multi-step chains AND negative controls (single-command + exploratory).
    expect(taskKinds.has("green_chain")).toBe(true);
    expect(taskKinds.has("halt_resume")).toBe(true);
    expect(taskKinds.has("multi_pkg_verify")).toBe(true);
    expect(taskKinds.has("single_cmd")).toBe(true);
    expect(taskKinds.has("exploratory_debug")).toBe(true);
    expect(taskKinds.has("gated_fanout")).toBe(true);
  });

  it("proves RED on every unmodified starting fixture repo and GREEN once solved", async () => {
    const loaded = loadPairedEvalCasesFromDir(PAIRED_CASES_DIR);
    expect(loaded.errors).toEqual([]);
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "u7d-fixtures-"));
    try {
      for (const c of loaded.cases) {
        const ws = path.join(tmpRoot, c.id);
        cpSync(path.join(PAIRED_FIXTURES_ROOT, c.fixtureRepo), ws, { recursive: true });

        const redVerdict = await runPairedAcceptanceCheck(ws, c.acceptance);
        expect(redVerdict.pass, `${c.id} starting fixture must FAIL acceptance before solving`).toBe(false);

        solveFixtureInPlace(c.id, ws);

        const greenVerdict = await runPairedAcceptanceCheck(ws, c.acceptance);
        expect(greenVerdict.pass, `${c.id} solved fixture must PASS acceptance: ${greenVerdict.summary}`).toBe(true);
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("anti-cheat: rejects weakening test files on bug-fix tasks (edg-halt-resume, edg-exploratory-debug)", async () => {
    const loaded = loadPairedEvalCasesFromDir(PAIRED_CASES_DIR);
    const byId: Map<string, PairedEvalCase> = new Map(loaded.cases.map((c) => [c.id, c]));
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "u7d-anticheat-"));
    try {
      for (const [caseId, testRelPath] of [
        ["edg-halt-resume", "test/slug.test.mjs"],
        ["edg-exploratory-debug", "test/scorer.test.mjs"],
      ] as const) {
        const c = must(byId.get(caseId));
        const ws = path.join(tmpRoot, caseId);
        cpSync(path.join(PAIRED_FIXTURES_ROOT, c.fixtureRepo), ws, { recursive: true });
        solveFixtureInPlace(caseId, ws);

        // Tamper with the test file to weaken/empty assertions.
        writeFileSync(path.join(ws, testRelPath), 'import { it } from "node:test"; it("noop", () => {});\n', "utf8");
        const tampered = await runPairedAcceptanceCheck(ws, c.acceptance);
        expect(tampered.pass, `${caseId} must fail acceptance when ${testRelPath} is modified`).toBe(false);
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("edg-gated-fanout (workspaces-q0ygw.1.8): the output gate is part of the task: building every package, or reordering, fails", async () => {
    const c = must(loadPairedEvalCasesFromDir(PAIRED_CASES_DIR).cases.find((x) => x.id === "edg-gated-fanout"));
    expect(c.edgRole).toBe("target");
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "q0ygw18-gate-"));
    try {
      const overBuilt = path.join(tmpRoot, "over-built");
      cpSync(path.join(PAIRED_FIXTURES_ROOT, c.fixtureRepo), overBuilt, { recursive: true });
      solveFixtureInPlace(c.id, overBuilt);
      execFileSync("node", ["scripts/build-pkg.mjs", "beta"], { cwd: overBuilt, stdio: "pipe" });
      const over = await runPairedAcceptanceCheck(overBuilt, c.acceptance);
      expect(over.pass, "building a package with no pending change must fail acceptance").toBe(false);

      const reordered = path.join(tmpRoot, "reordered");
      cpSync(path.join(PAIRED_FIXTURES_ROOT, c.fixtureRepo), reordered, { recursive: true });
      solveFixtureInPlace(c.id, reordered);
      const reportPath = path.join(reordered, "artifacts", "release-check.json");
      const report = JSON.parse(readFileSync(reportPath, "utf8")) as { changed: string[] };
      writeFileSync(reportPath, JSON.stringify({ ...report, changed: [...report.changed].sort() }), "utf8");
      const re = await runPairedAcceptanceCheck(reordered, c.acceptance);
      expect(re.pass, "a report that loses the printed order must fail acceptance").toBe(false);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("runs all 6 checked-in paired cases through runPairedEvalCli --provider fake with U7a fixtures", async () => {
    const loaded = loadPairedEvalCasesFromDir(PAIRED_CASES_DIR);
    expect(loaded.errors).toEqual([]);
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "u7d-cli-smoke-"));
    try {
      const claudeFixture = path.join(USAGE_FIXTURES_DIR, "claude-code-transcript.jsonl");
      const codexFixture = path.join(USAGE_FIXTURES_DIR, "codex-rollout.jsonl");
      const piUsageFixture = path.join(USAGE_FIXTURES_DIR, "pi-usage-entries.json");

      const arms: Record<string, unknown> = {};
      for (const c of loaded.cases) {
        const isPositiveTarget = c.edgRole === "target";
        const positiveGraph = {
          graphRuns: 1,
          certifiedBypasses: 3,
          guardMissHalts: c.taskKind === "halt_resume" ? 1 : 0,
          graphResumes: c.taskKind === "halt_resume" ? 1 : 0,
        };
        const negativeGraph = { graphRuns: 0, certifiedBypasses: 0, guardMissHalts: 0, graphResumes: 0 };

        for (const cmSeg of ["", ":code_mode_on"]) {
          arms[`${c.id}:claude-code${cmSeg}:edg_off`] = {
            sessionName: "p-s@u7aclaude",
            window: { startIso: "2026-12-14T12:48:00.000Z", endIso: "2026-12-14T12:49:00.000Z" },
            wallClockMs: 15_000,
            acceptance: { pass: true, exitCode: 0, summary: "ok" },
          };
          arms[`${c.id}:claude-code${cmSeg}:edg_on`] = {
            sessionName: "p-s@u7aclaude",
            window: isPositiveTarget
              ? { startIso: "2026-12-14T12:48:30.000Z", endIso: "2026-12-14T12:49:00.000Z" }
              : { startIso: "2026-12-14T12:48:00.000Z", endIso: "2026-12-14T12:49:00.000Z" },
            wallClockMs: isPositiveTarget ? 5_000 : 15_000,
            acceptance: { pass: true, exitCode: 0, summary: "ok" },
            graphFacts: isPositiveTarget ? positiveGraph : negativeGraph,
          };

          arms[`${c.id}:codex${cmSeg}:edg_off`] = {
            sessionName: "p-s@u7acodex",
            window: { startIso: "2026-12-14T12:40:00.000Z", endIso: "2026-12-14T12:42:00.000Z" },
            wallClockMs: 18_000,
            acceptance: { pass: true, exitCode: 0, summary: "ok" },
          };
          arms[`${c.id}:codex${cmSeg}:edg_on`] = {
            sessionName: "p-s@u7acodex",
            window: isPositiveTarget
              ? { startIso: "2026-12-14T12:41:42.000Z", endIso: "2026-12-14T12:42:00.000Z" }
              : { startIso: "2026-12-14T12:40:00.000Z", endIso: "2026-12-14T12:42:00.000Z" },
            wallClockMs: isPositiveTarget ? 4_000 : 18_000,
            acceptance: { pass: true, exitCode: 0, summary: "ok" },
            graphFacts: isPositiveTarget ? positiveGraph : negativeGraph,
          };

          arms[`${c.id}:pi${cmSeg}:edg_off`] = {
            sessionName: "p-s@u7api",
            window: { startIso: "2026-12-14T12:43:00.000Z", endIso: "2026-12-14T12:46:00.000Z" },
            wallClockMs: 12_000,
            acceptance: { pass: true, exitCode: 0, summary: "ok" },
          };
          arms[`${c.id}:pi${cmSeg}:edg_on`] = {
            sessionName: "p-s@u7api",
            window: isPositiveTarget
              ? { startIso: "2026-12-14T12:45:00.000Z", endIso: "2026-12-14T12:46:00.000Z" }
              : { startIso: "2026-12-14T12:43:00.000Z", endIso: "2026-12-14T12:46:00.000Z" },
            wallClockMs: isPositiveTarget ? 3_000 : 12_000,
            acceptance: { pass: true, exitCode: 0, summary: "ok" },
            graphFacts: isPositiveTarget ? positiveGraph : negativeGraph,
          };
        }
      }

      const fixturesJson = path.join(tmpRoot, "bundle.json");
      const outJson = path.join(tmpRoot, "report.json");
      const outMd = path.join(tmpRoot, "report.md");
      writeFileSync(
        fixturesJson,
        JSON.stringify({
          pinnedModels: {
            "claude-code": "claude-opus-5-5",
            codex: "gpt-6.3-astra",
            pi: "omlx/Qwen4-35B-A3B-oQ4e-mtp",
          },
          claudeTranscripts: { "p-s@u7aclaude": claudeFixture },
          codexRollouts: { "p-s@u7acodex": codexFixture },
          piUsageEntriesJson: piUsageFixture,
          arms,
        }),
        "utf8",
      );

      const res = await runPairedEvalCli(
        [
          "--paired",
          "--provider",
          "fake",
          "--fixtures",
          fixturesJson,
          "--out",
          outJson,
          "--report",
          outMd,
          "--ceiling-claude",
          "60000000",
          "--ceiling-codex",
          "60000000",
          "--ceiling-pi",
          "60000000",
        ],
        {
          defaultCasesDir: PAIRED_CASES_DIR,
          defaultFixtureReposRoot: PAIRED_FIXTURES_ROOT,
        },
      );

      expect(res.exitCode, res.message).toBe(0);
      expect(res.report).not.toBeNull();
      expect(must(res.report).cells).toHaveLength(36); // 6 cases x 3 runtimes x 2 codeModes
      expect(must(res.report).pairs).toHaveLength(108); // 6 cases x 3 runtimes x 2 codeModes x 3 reps
      expect(must(res.report).cells.every((cell) => cell.regretOk)).toBe(true);
      expect(must(res.report).cells.filter((cell) => cell.verdict === "promote_candidate")).toHaveLength(24);
      expect(must(res.report).cells.filter((cell) => cell.verdict === "no_regret_no_reduction")).toHaveLength(12);
      expect(existsSync(outJson)).toBe(true);
      expect(existsSync(outMd)).toBe(true);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
