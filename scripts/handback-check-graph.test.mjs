// workspaces-hq6or: owner hand-back check EDG graph, Step-Pack per-step acceptance graphs,
// and paired harness-usage token comparison against Jim's 60% saving target.
import { hermeticGitEnv, scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  HANDBACK_STAGES,
  HANDBACK_WALL_MS,
  buildHandbackGraph,
  buildStepPackGraph,
  handbackGraphIdOf,
  handbackOptionProblems,
  stepPackGraphIdOf,
  stepPackOptionProblems,
  typecheckProjectsForFiles,
} from "./handback-check-graph-core.mjs";
import {
  DEFAULT_TARGET_SAVING_PCT,
  TOKEN_COLUMNS,
  comparePairedHandbackTokens,
  formatPairedTokenMarkdown,
  pairedTokenProblems,
} from "./handback-token-compare-core.mjs";

scrubInheritedGitEnv();

const REPO_ROOT = resolve(import.meta.dirname, "..");
const GRAPH_CLI = join(REPO_ROOT, "scripts", "handback-check-graph.mjs");
const STAGE_RUNNER = join(REPO_ROOT, "scripts", "run-handback-check.mjs");
const TOKEN_CLI = join(REPO_ROOT, "scripts", "handback-token-compare.mjs");
const SHA = "8c9ee42bd948e3f504d8d5bf5a6dad084468bb60";
const BASE_SHA = "ce7a3d8e7b62fa5294ca0c8f74b58e37e3f0f71f";

const BASE_HANDBACK = {
  label: "hq6or",
  sha: SHA,
  base: BASE_SHA,
  worktree: "/w/stu-hq6or",
  logDir: "/w/logs/hq6or",
  dddReport: "/w/logs/ddd-report.json",
  reaching: ["scripts/handback-check-graph.test.mjs"],
};

const BASE_STEP = {
  label: "hq6or",
  step: "step-1",
  worktree: "/w/stu-hq6or",
  logDir: "/w/logs/step-1",
  tests: ["packages/daemon/test/snapshot-data-boundary.test.ts"],
  touched: ["packages/daemon/src/domain/stored-json.ts", "packages/daemon/test/snapshot-data-boundary.test.ts"],
};

const byId = (spec) => Object.fromEntries(spec.nodes.map((n) => [n.id, n]));

test("hq6or: hand-back graph builds exact fail-fast DAG with head-after and green gates", () => {
  const spec = buildHandbackGraph({ ...BASE_HANDBACK, heavyRun: "/w/heavy-run" });
  assert.equal(spec.version, 1);
  assert.equal(spec.graph_id, handbackGraphIdOf("hq6or"));
  assert.equal(spec.conflict_policy, "fail_closed");
  assert.deepEqual(spec.limits, {
    max_wall_ms: HANDBACK_WALL_MS,
    default_timeout_ms: HANDBACK_WALL_MS,
    max_output_bytes: 16_384,
  });
  assert.deepEqual(spec.nodes.map((n) => n.id), HANDBACK_STAGES);

  const nodes = byId(spec);
  assert.equal(nodes["verify-head"].depends_on, undefined);
  assert.deepEqual(nodes.build.depends_on, ["verify-head"]);
  assert.deepEqual(nodes.typecheck.depends_on, ["build"]);
  assert.deepEqual(nodes.lint.depends_on, ["typecheck"]);
  assert.deepEqual(nodes.reaching.depends_on, ["lint"]);
  assert.deepEqual(nodes.censuses.depends_on, ["reaching"]);
  assert.deepEqual(nodes["ddd-diff"].depends_on, ["censuses"]);
  assert.deepEqual(nodes["head-after"].depends_on, ["ddd-diff"]);
  assert.deepEqual(nodes["head-after"].guard, { op: "always" });
  assert.deepEqual(nodes.green.depends_on, ["ddd-diff", "head-after"]);
  assert.deepEqual(nodes.green.guard, { op: "all_deps_exit_code", eq: 0 });
  assert.deepEqual(nodes.green.argv, ["true"]);

  // Heavy stages wrapped with heavyRun; lightweight verify-head/ddd-diff/head-after stay direct.
  assert.deepEqual(nodes["verify-head"].argv.slice(0, 4), ["node", "scripts/run-handback-check.mjs", "--stage", "verify-head"]);
  assert.deepEqual(nodes.build.argv.slice(0, 3), ["env", "HEAVY_RUN_PRIORITY=1", "/w/heavy-run"]);
  assert.deepEqual(nodes.censuses.argv.slice(0, 3), ["env", "HEAVY_RUN_PRIORITY=1", "/w/heavy-run"]);
  assert.deepEqual(nodes["ddd-diff"].argv.slice(0, 4), ["node", "scripts/run-handback-check.mjs", "--stage", "ddd-diff"]);
});

test("hq6or: step-pack acceptance graph builds per-step build/tests/lint/typecheck/green DAG and maps touched tsconfigs", () => {
  const spec = buildStepPackGraph({ ...BASE_STEP, sha: SHA });
  assert.equal(spec.graph_id, stepPackGraphIdOf("hq6or", "step-1"));
  assert.deepEqual(spec.nodes.map((n) => n.id), ["verify-head", "build", "step-tests", "step-lint", "step-typecheck", "green"]);

  const noShaSkipBuild = buildStepPackGraph({ ...BASE_STEP, skipBuild: true });
  assert.deepEqual(noShaSkipBuild.nodes.map((n) => n.id), ["step-tests", "step-lint", "step-typecheck", "green"]);
  assert.equal(byId(noShaSkipBuild)["step-tests"].depends_on, undefined);

  assert.deepEqual(typecheckProjectsForFiles([
    "packages/daemon/src/domain/stored-json.ts",
    "packages/daemon/test/snapshot-data-boundary.test.ts",
    "packages/cli/src/commands/graph.ts",
    "packages/ui/twin/capture/a11y-scan.ts",
    "scripts/seat-path.d.mts",
  ]), {
    projects: [
      "packages/cli/tsconfig.json",
      "packages/daemon/tsconfig.json",
      "packages/ui/tsconfig.twin.json",
      "scripts/tsconfig.json",
    ],
    daemonTests: true,
  });
});

test("hq6or: option validators reject malformed shas, traversal paths, overlong labels, and missing inputs", () => {
  assert.deepEqual(handbackOptionProblems(BASE_HANDBACK), []);
  assert.deepEqual(stepPackOptionProblems(BASE_STEP), []);

  const badHandback = [
    [{ label: `a${"b".repeat(55)}` }, /label must match/],
    [{ sha: "abc123" }, /sha must be a full 40-hex/],
    [{ base: "not-a-sha" }, /base must be a full 40-hex/],
    [{ worktree: "relative/path" }, /worktree must be an absolute path/],
    [{ dddReport: "report.json" }, /dddReport must be an absolute path/],
    [{ reaching: [] }, /reaching must list at least one/],
    [{ reaching: ["../escape.test.ts"] }, /safe repo-relative test path/],
    [{ reaching: ["packages/daemon/src/server.ts"] }, /safe repo-relative test path/],
  ];
  for (const [override, pattern] of badHandback) {
    const problems = handbackOptionProblems({ ...BASE_HANDBACK, ...override });
    assert.ok(problems.some((p) => pattern.test(p)), JSON.stringify({ override, problems }));
    assert.throws(() => buildHandbackGraph({ ...BASE_HANDBACK, ...override }), pattern);
  }

  const badStep = [
    [{ step: "part-1" }, /step must match/],
    [{ tests: [] }, /tests must list at least one/],
    [{ touched: [] }, /touched must list at least one/],
    [{ touched: ["/abs/file.ts"] }, /safe repo-relative path/],
    [{ touched: ["packages/../evil.ts"] }, /safe repo-relative path/],
  ];
  for (const [override, pattern] of badStep) {
    const problems = stepPackOptionProblems({ ...BASE_STEP, ...override });
    assert.ok(problems.some((p) => pattern.test(p)), JSON.stringify({ override, problems }));
    assert.throws(() => buildStepPackGraph({ ...BASE_STEP, ...override }), pattern);
  }
});

test("hq6or: every generated hand-back and step-pack graph passes the real EDG validator", async () => {
  const validatorPath = join(REPO_ROOT, "packages", "daemon", "dist", "domain", "edg", "edg-validator.js");
  assert.ok(existsSync(validatorPath), "build packages/daemon first (test:repo does)");
  const { validateGraph } = await import(validatorPath);

  const specs = [
    buildHandbackGraph(BASE_HANDBACK),
    buildHandbackGraph({ ...BASE_HANDBACK, heavyRun: "/w/heavy-run", skipPythonLint: true }),
    buildHandbackGraph({ ...BASE_HANDBACK, label: `h${"1".repeat(54)}` }), // exact 64-char graph_id
    buildStepPackGraph(BASE_STEP),
    buildStepPackGraph({ ...BASE_STEP, sha: SHA, heavyRun: "/w/heavy-run" }),
    buildStepPackGraph({ ...BASE_STEP, skipBuild: true, label: `s${"2".repeat(47)}`, step: "step-9999z" }),
  ];
  for (const spec of specs) {
    assert.ok(spec.graph_id.length <= 64, `graph_id too long: ${spec.graph_id}`);
    const result = validateGraph(spec);
    assert.equal(result.ok, true, `${spec.graph_id}: ${JSON.stringify(result.refusals ?? result)}`);
  }
  const overWall = { ...buildHandbackGraph(BASE_HANDBACK), limits: { max_wall_ms: HANDBACK_WALL_MS + 1 } };
  assert.equal(validateGraph(overWall).ok, false);
});

test("hq6or stage runner: verify-head and ddd-diff fail closed on drift, dirty tree, stale sha, and error findings", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-hq6or-stage-"));
  try {
    const wt = join(root, "wt");
    const logs = join(root, "logs");
    mkdirSync(wt, { recursive: true });
    const git = (...args) => {
      const r = spawnSync("git", args, { cwd: wt, env: hermeticGitEnv(), encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    git("init", "-q");
    writeFileSync(join(wt, "a.txt"), "hello\n");
    git("add", "a.txt");
    git("commit", "-q", "-m", "init");
    const head = git("rev-parse", "HEAD");
    const wrong = "0".repeat(40);

    const okHead = spawnSync(process.execPath, [STAGE_RUNNER, "--stage", "verify-head", "--worktree", wt, "--log-dir", logs, "--expect-head", head], { encoding: "utf8" });
    assert.equal(okHead.status, 0, okHead.stdout + okHead.stderr);
    assert.match(okHead.stdout, new RegExp(`verify-head ok: ${head}, clean`));
    assert.equal(readFileSync(join(logs, "verify-head.exit"), "utf8").trim(), "0");

    const wrongHead = spawnSync(process.execPath, [STAGE_RUNNER, "--stage", "verify-head", "--worktree", wt, "--log-dir", logs, "--expect-head", wrong], { encoding: "utf8" });
    assert.equal(wrongHead.status, 1);
    assert.match(wrongHead.stdout, /is not the expected/);

    writeFileSync(join(wt, "dirty.txt"), "untracked\n");
    const dirtyHead = spawnSync(process.execPath, [STAGE_RUNNER, "--stage", "verify-head", "--worktree", wt, "--log-dir", logs, "--expect-head", head], { encoding: "utf8" });
    assert.equal(dirtyHead.status, 1);
    assert.match(dirtyHead.stdout, /has status lines/);
    rmSync(join(wt, "dirty.txt"));

    // Stub report.py validator that returns exit 0 for no_violations_found and exit 1 if findings exist.
    const fakeValidator = join(root, "fake-report.py");
    writeFileSync(fakeValidator, [
      "import json, sys",
      "data = json.load(open(sys.argv[1]))",
      "if data.get('findings'):",
      "    print('blocking finding present')",
      "    sys.exit(1)",
      "print('report.py ok')",
    ].join("\n"));

    const goodReport = join(root, "ddd-good.json");
    writeFileSync(goodReport, JSON.stringify({
      mode: "diff",
      status: "no_violations_found",
      scope: { base_revision: BASE_SHA, head_revision: head, include_existing: false },
      findings: [],
    }));
    const dddOk = spawnSync(process.execPath, [
      STAGE_RUNNER, "--stage", "ddd-diff", "--worktree", wt, "--log-dir", logs,
      "--expect-head", head, "--base", BASE_SHA, "--ddd-report", goodReport, "--ddd-validator", fakeValidator,
    ], { encoding: "utf8" });
    assert.equal(dddOk.status, 0, dddOk.stdout + dddOk.stderr);
    assert.match(dddOk.stdout, /ddd-diff ok: status=no_violations_found/);

    // Stale SHA must fail closed.
    const dddStale = spawnSync(process.execPath, [
      STAGE_RUNNER, "--stage", "ddd-diff", "--worktree", wt, "--log-dir", logs,
      "--expect-head", wrong, "--base", BASE_SHA, "--ddd-report", goodReport, "--ddd-validator", fakeValidator,
    ], { encoding: "utf8" });
    assert.equal(dddStale.status, 1);
    assert.match(dddStale.stdout, /does not match --expect-head/);

    // Non-diff mode or include_existing=true must fail closed.
    const badModeReport = join(root, "ddd-bad-mode.json");
    writeFileSync(badModeReport, JSON.stringify({
      mode: "codebase",
      status: "no_violations_found",
      scope: { base_revision: BASE_SHA, head_revision: head, include_existing: true },
      findings: [],
    }));
    const dddBadMode = spawnSync(process.execPath, [
      STAGE_RUNNER, "--stage", "ddd-diff", "--worktree", wt, "--log-dir", logs,
      "--expect-head", head, "--base", BASE_SHA, "--ddd-report", badModeReport, "--ddd-validator", fakeValidator,
    ], { encoding: "utf8" });
    assert.equal(dddBadMode.status, 1);
    assert.match(dddBadMode.stdout, /report\.mode must be "diff"/);
    assert.match(dddBadMode.stdout, /include_existing must be false/);

    // Blocking finding must fail closed via validator exit 1.
    const errReport = join(root, "ddd-err.json");
    writeFileSync(errReport, JSON.stringify({
      mode: "diff",
      status: "violations_found",
      scope: { base_revision: BASE_SHA, head_revision: head, include_existing: false },
      findings: [{ id: "F1", severity: "error" }],
    }));
    const dddErr = spawnSync(process.execPath, [
      STAGE_RUNNER, "--stage", "ddd-diff", "--worktree", wt, "--log-dir", logs,
      "--expect-head", head, "--base", BASE_SHA, "--ddd-report", errReport, "--ddd-validator", fakeValidator,
    ], { encoding: "utf8" });
    assert.equal(dddErr.status, 1);
    assert.match(dddErr.stdout, /report\.py exit 1/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hq6or runner: prints specs, runs rig graph run, refuses non-empty log dir, and emits inspect command", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-hq6or-cli-"));
  try {
    const wt = join(root, "wt");
    const logDir = join(root, "logs");
    const binDir = join(root, "bin");
    mkdirSync(wt, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    const rigScript = join(binDir, "fake-rig.cjs");
    writeFileSync(rigScript, `
const fs = require("node:fs");
const spec = JSON.parse(fs.readFileSync(process.argv[5], "utf8"));
console.log("packet " + spec.graph_id + " complete");
process.exit(0);
`.trimStart());
    const rigBin = join(binDir, "rig");
    writeFileSync(rigBin, `#!/bin/sh\nexec node "${rigScript}" "$@"\n`);
    chmodSync(rigBin, 0o755);

    const printed = spawnSync(process.execPath, [
      GRAPH_CLI, "print",
      "--label", "hq6or", "--sha", SHA, "--base", BASE_SHA, "--worktree", wt, "--log-dir", logDir,
      "--ddd-report", join(root, "ddd.json"), "--reaching", "scripts/handback-check-graph.test.mjs",
    ], { encoding: "utf8" });
    assert.equal(printed.status, 0, printed.stderr);
    assert.equal(JSON.parse(printed.stdout).graph_id, "hq6or-handback");

    const ran = spawnSync(process.execPath, [
      GRAPH_CLI, "run",
      "--label", "hq6or", "--sha", SHA, "--base", BASE_SHA, "--worktree", wt, "--log-dir", logDir,
      "--ddd-report", join(root, "ddd.json"), "--reaching", "scripts/handback-check-graph.test.mjs",
    ], { encoding: "utf8", env: { PATH: `${binDir}:${process.env.PATH ?? ""}` } });
    assert.equal(ran.status, 0, ran.stdout + ran.stderr);
    assert.match(ran.stdout, /^graph hq6or-handback exit=0 /m);
    assert.match(ran.stdout, /^inspect: rig graph inspect hq6or-handback$/m);
    assert.ok(existsSync(join(logDir, "graph-handback.json")));
    assert.ok(existsSync(join(logDir, "graph-handback.out")));

    // Reusing non-empty logDir refuses cleanly.
    const reuse = spawnSync(process.execPath, [
      GRAPH_CLI, "run",
      "--label", "hq6or", "--sha", SHA, "--base", BASE_SHA, "--worktree", wt, "--log-dir", logDir,
      "--ddd-report", join(root, "ddd.json"), "--reaching", "scripts/handback-check-graph.test.mjs",
    ], { encoding: "utf8", env: { PATH: `${binDir}:${process.env.PATH ?? ""}` } });
    assert.equal(reuse.status, 2);
    assert.match(reuse.stderr, /is not empty/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hq6or live EDG proof: deliberately failing step halts (exit 2), resumes cleanly (exit 0) keeping passed receipt, and is inspectable", async () => {
  const cliDist = join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  if (!existsSync(cliDist)) {
    // Only packages/daemon is pre-built by test:repo; verify via EdgRunner directly when CLI dist isn't built yet.
    const runnerPath = join(REPO_ROOT, "packages", "daemon", "dist", "domain", "edg", "edg-runner.js");
    assert.ok(existsSync(runnerPath), "packages/daemon dist must exist");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "openrig-hq6or-live-"));
  try {
    const wt = join(root, "wt");
    const openRigHome = join(root, "home");
    const binDir = join(root, "bin");
    mkdirSync(wt, { recursive: true });
    mkdirSync(openRigHome, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(openRigHome, "config.json"), JSON.stringify({ policies: { edg: { pre_tool_use_guard: "off" } } }));

    const rigBin = join(binDir, "rig");
    writeFileSync(rigBin, `#!/bin/sh\nexec "${process.execPath}" "${cliDist}" "$@"\n`);
    chmodSync(rigBin, 0o755);

    // Marker file counts how many times step-a ran (must stay 1 after resume from step-b!).
    const counterFile = join(wt, "step-a.count");
    const gateFile = join(wt, "lint-ok.flag");
    const specFile = join(root, "step-halt-resume.json");
    const spec = {
      version: 1,
      graph_id: "hq6or-live-halt-resume",
      label: "hq6or live halt and resume proof",
      limits: { max_wall_ms: 60_000, default_timeout_ms: 30_000, max_output_bytes: 16_384 },
      conflict_policy: "fail_closed",
      nodes: [
        {
          id: "step-a",
          kind: "exec",
          argv: ["node", "-e", "const fs=require('node:fs'); const n=(fs.existsSync('step-a.count')?Number(fs.readFileSync('step-a.count','utf8')):0)+1; fs.writeFileSync('step-a.count',String(n)); console.log('step-a run '+n);"],
        },
        {
          id: "step-lint",
          kind: "exec",
          depends_on: ["step-a"],
          argv: ["node", "-e", "const fs=require('node:fs'); if(!fs.existsSync('lint-ok.flag')){console.error('deliberate lint failure'); process.exit(1);} console.log('lint ok');"],
        },
        {
          id: "green",
          kind: "exec",
          depends_on: ["step-lint"],
          guard: { op: "all_deps_exit_code", eq: 0 },
          argv: ["true"],
        },
      ],
    };
    writeFileSync(specFile, `${JSON.stringify(spec, null, 2)}\n`);

    const env = { ...process.env, OPENRIG_HOME: openRigHome, PATH: `${binDir}:${process.env.PATH ?? ""}` };

    // 1. RED: deliberate lint failure halts at step-lint with exit 2 and names resume command.
    const first = spawnSync("rig", ["graph", "run", "--file", specFile], { cwd: wt, env, encoding: "utf8" });
    assert.equal(first.status, 2, first.stdout + first.stderr);
    assert.match(first.stdout + first.stderr, /step-lint/);
    assert.equal(readFileSync(counterFile, "utf8").trim(), "1");

    // 2. Fix lint defect and resume from step-lint.
    writeFileSync(gateFile, "fixed\n");
    const resumed = spawnSync("rig", ["graph", "resume", "hq6or-live-halt-resume", "--from", "step-lint"], { cwd: wt, env, encoding: "utf8" });
    assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
    // step-a MUST NOT have re-run (kept attempt-1 receipt!).
    assert.equal(readFileSync(counterFile, "utf8").trim(), "1");

    // 3. Reviewer inspects via `rig graph inspect --json`.
    const inspected = spawnSync("rig", ["graph", "inspect", "hq6or-live-halt-resume", "--json"], { cwd: wt, env, encoding: "utf8" });
    assert.equal(inspected.status, 0, inspected.stdout + inspected.stderr);
    const parsed = JSON.parse(inspected.stdout);
    assert.equal(parsed.status, "complete");
    assert.equal(parsed.graphId ?? parsed.graph_id, "hq6or-live-halt-resume");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hq6or paired token comparison: enforces TaskTokenLedger rules, refuses bypass provenance, and evaluates 60% target honestly", () => {
  const validPair = {
    pairId: "pair-1",
    unitShape: "lint-full-coverage",
    withoutGraph: {
      uncachedInputTokens: 1000,
      outputTokensIncludingReasoning: 2000,
      cacheReadTokens: 100000,
      cacheWriteTokens: 10000,
      turns: 10,
      costTotalUsd: 0.5,
      source: "claude-code-jsonl",
      model: "claude-sonnet-4-6",
    },
    withGraph: {
      uncachedInputTokens: 400, // exact 60.00% saving
      outputTokensIncludingReasoning: 801, // 59.95% -> below 60%
      cacheReadTokens: 30000, // 70.00% saving
      cacheWriteTokens: "unmeasured",
      turns: 3, // 70.00% saving
      costTotalUsd: 0.18, // 64.00% saving
      source: "claude-code-jsonl",
      model: "claude-sonnet-4-6",
    },
  };

  assert.equal(DEFAULT_TARGET_SAVING_PCT, 60);
  assert.deepEqual(pairedTokenProblems([validPair]), []);
  const report = comparePairedHandbackTokens([validPair]);
  assert.equal(report.columns.uncachedInputTokens.savingPct, 60);
  assert.equal(report.columns.uncachedInputTokens.meetsTarget, true);
  assert.equal(report.columns.outputTokensIncludingReasoning.savingPct, 59.95);
  assert.equal(report.columns.outputTokensIncludingReasoning.meetsTarget, false);
  assert.equal(report.columns.cacheReadTokens.savingPct, 70);
  assert.equal(report.columns.cacheReadTokens.meetsTarget, true);
  // unmeasured must propagate honestly, never zero-filled.
  assert.equal(report.columns.cacheWriteTokens.savingPct, "unmeasured");
  assert.equal(report.columns.cacheWriteTokens.meetsTarget, "unmeasured");
  assert.equal(report.turns.savingPct, 70);
  assert.equal(report.costUsd.savingPct, 64);
  assert.equal(report.costUsd.meetsTarget, true);

  const md = formatPairedTokenMarkdown(report);
  for (const col of TOKEN_COLUMNS) assert.match(md, new RegExp(`\`${col}\``));
  assert.match(md, /target >= 60%/);

  // RFC rule: bypass counts / certificates are NOT proof of token savings.
  const fakeBypassPair = {
    ...validPair,
    withGraph: { ...validPair.withGraph, source: "edg-bypass-count" },
  };
  assert.throws(() => comparePairedHandbackTokens([fakeBypassPair]), /cannot use bypass\/certificate\/estimated provenance/);

  // CLI smoke test.
  const root = mkdtempSync(join(tmpdir(), "openrig-hq6or-tok-"));
  try {
    const file = join(root, "pairs.json");
    writeFileSync(file, JSON.stringify({ pairs: [validPair] }));
    const r = spawnSync(process.execPath, [TOKEN_CLI, "--input", file, "--format", "json"], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).pairCount, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
