// workspaces-hq6or: owner hand-back check EDG graph, Step-Pack per-step acceptance graphs,
// and paired harness-usage token comparison against Jim's 60% saving target.
import { hermeticGitEnv, scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  HANDBACK_STAGES,
  HANDBACK_WALL_MS,
  buildHandbackGraph,
  buildStepPackGraph,
  discoverReachingTests,
  groupTestFilesByRunner,
  handbackGraphIdOf,
  handbackOptionProblems,
  parseTestCountOutput,
  stepPackGraphIdOf,
  stepPackOptionProblems,
  typecheckProjectsForFiles,
  validateCensusOutput,
} from "./handback-check-graph-core.mjs";
import {
  DEFAULT_TARGET_SAVING_PCT,
  TOKEN_COLUMNS,
  comparePairedHandbackTokens,
  formatPairedTokenMarkdown,
  pairedTokenProblems,
} from "./handback-token-compare-core.mjs";
import { REPO_TEST_VARIABLES } from "./repo-test-env.mjs";

/** @import { ExecNode, GraphSpec, HandbackOptionInput, StepPackOptionInput } from "./handback-check-graph-core.mjs" */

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
};

const BASE_STEP = {
  label: "hq6or",
  step: "step-1",
  base: BASE_SHA,
  worktree: "/w/stu-hq6or",
  logDir: "/w/logs/step-1",
  tests: ["packages/daemon/test/snapshot-data-boundary.test.ts"],
  touched: ["packages/daemon/src/domain/stored-json.ts", "packages/daemon/test/snapshot-data-boundary.test.ts"],
};

/**
 * @param {GraphSpec} spec
 * @param {string} id
 * @returns {ExecNode}
 */
function nodeOf(spec, id) {
  const node = spec.nodes.find((n) => n.id === id);
  assert.ok(node, "graph has no node " + id);
  return node;
}

test("hq6or: hand-back graph builds fail-fast DAG with diff-based reaching, pinned censuses, and standard FIFO heavy-run (N1)", () => {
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

  assert.equal(nodeOf(spec, "verify-head").depends_on, undefined);
  assert.deepEqual(nodeOf(spec, "build").depends_on, ["verify-head"]);
  assert.deepEqual(nodeOf(spec, "typecheck").depends_on, ["build"]);
  assert.deepEqual(nodeOf(spec, "lint").depends_on, ["typecheck"]);
  assert.deepEqual(nodeOf(spec, "reaching").depends_on, ["lint"]);
  assert.deepEqual(nodeOf(spec, "censuses").depends_on, ["reaching"]);
  assert.deepEqual(nodeOf(spec, "ddd-diff").depends_on, ["censuses"]);
  assert.deepEqual(nodeOf(spec, "head-after").depends_on, ["ddd-diff"]);
  assert.deepEqual(nodeOf(spec, "head-after").guard, { op: "always" });
  assert.deepEqual(nodeOf(spec, "green").depends_on, ["ddd-diff", "head-after"]);
  assert.deepEqual(nodeOf(spec, "green").guard, { op: "all_deps_exit_code", eq: 0 });
  assert.deepEqual(nodeOf(spec, "green").argv, ["true"]);

  // Heavy stages use standard FIFO heavy-run without HEAVY_RUN_PRIORITY=1 (reserved for CoS merge gate).
  assert.deepEqual(nodeOf(spec, "verify-head").argv.slice(0, 4), ["node", "scripts/run-handback-check.mjs", "--stage", "verify-head"]);
  assert.deepEqual(nodeOf(spec, "build").argv.slice(0, 2), ["/w/heavy-run", "node"]);
  assert.deepEqual(nodeOf(spec, "censuses").argv.slice(0, 2), ["/w/heavy-run", "node"]);
  for (const node of spec.nodes) {
    assert.ok(!node.argv.includes("HEAVY_RUN_PRIORITY=1"), `node ${node.id} must not use merge-gate priority lane`);
  }
  assert.ok(nodeOf(spec, "reaching").argv.includes("--base") && nodeOf(spec, "reaching").argv.includes(BASE_SHA));
  assert.ok(nodeOf(spec, "reaching").argv.includes("--expect-head") && nodeOf(spec, "reaching").argv.includes(SHA));
  assert.ok(nodeOf(spec, "censuses").argv.includes("--expect-head") && nodeOf(spec, "censuses").argv.includes(SHA));

  // Explicit --reaching-none mode passes flag + reason through to reaching stage.
  const docsSpec = buildHandbackGraph({ ...BASE_HANDBACK, reachingNone: true, reachingNoneReason: "docs-only update" });
  const docsReachingArgv = nodeOf(docsSpec, "reaching").argv;
  assert.ok(docsReachingArgv.includes("--reaching-none"));
  assert.ok(docsReachingArgv.includes("docs-only update"));
});

test("hq6or F001 + F004: step-pack graph requires step-red before build/tests and emits real package test/tsconfig.json paths", () => {
  const spec = buildStepPackGraph({ ...BASE_STEP, sha: SHA, heavyRun: "/w/heavy-run" });
  assert.equal(spec.graph_id, stepPackGraphIdOf("hq6or", "step-1"));
  assert.deepEqual(spec.nodes.map((n) => n.id), ["verify-head", "step-red", "build", "step-tests", "step-lint", "step-typecheck", "green"]);
  assert.deepEqual(nodeOf(spec, "step-red").depends_on, ["verify-head"]);
  assert.deepEqual(nodeOf(spec, "build").depends_on, ["step-red"]);
  assert.ok(nodeOf(spec, "step-red").argv.includes("--base") && nodeOf(spec, "step-red").argv.includes(BASE_SHA));
  for (const node of spec.nodes) {
    assert.ok(!node.argv.includes("HEAVY_RUN_PRIORITY=1"), `step node ${node.id} must not use merge-gate priority lane`);
  }

  const noShaSkipBuild = buildStepPackGraph({ ...BASE_STEP, skipBuild: true });
  assert.deepEqual(noShaSkipBuild.nodes.map((n) => n.id), ["step-red", "step-tests", "step-lint", "step-typecheck", "green"]);
  assert.equal(nodeOf(noShaSkipBuild, "step-red").depends_on, undefined);
  assert.deepEqual(nodeOf(noShaSkipBuild, "step-tests").depends_on, ["step-red"]);

  // F001: every mapped package test tsconfig must be the real packages/<pkg>/test/tsconfig.json on disk.
  const plan = typecheckProjectsForFiles([
    "packages/daemon/src/domain/stored-json.ts",
    "packages/daemon/test/snapshot-data-boundary.test.ts",
    "packages/daemon/assets/plugins/openrig-core/hooks/scripts/check.mjs",
    "packages/cli/src/commands/graph.ts",
    "packages/cli/test/queue.test.ts",
    "packages/cli/scripts/gen.mts",
    "packages/ui/src/App.tsx",
    "packages/ui/test/app.test.ts",
    "packages/ui/twin/capture/a11y-scan.ts",
    "packages/tui/src/index.ts",
    "packages/tui/test/app.test.ts",
    "scripts/seat-path.d.mts",
  ]);
  assert.deepEqual(plan, {
    projects: [
      "packages/cli/scripts/tsconfig.json",
      "packages/cli/test/tsconfig.json",
      "packages/cli/tsconfig.json",
      "packages/daemon/assets/plugins/openrig-core/hooks/scripts/tsconfig.json",
      "packages/daemon/tsconfig.json",
      "packages/tui/test/tsconfig.json",
      "packages/tui/tsconfig.json",
      "packages/ui/test/tsconfig.json",
      "packages/ui/tsconfig.json",
      "packages/ui/tsconfig.twin.json",
      "scripts/tsconfig.json",
    ],
    daemonTests: true,
  });
  for (const proj of plan.projects) {
    assert.ok(existsSync(join(REPO_ROOT, proj)), `mapped tsconfig must exist on disk: ${proj}`);
  }
});

test("hq6or F001 runner: step-typecheck runs only targeted tsc --project without invoking run-typechecks.mjs", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-hq6or-f001-"));
  try {
    const wt = join(root, "wt");
    const logs = join(root, "logs");
    const binDir = join(root, "bin");
    const callsLog = join(root, "npx-calls.log");
    mkdirSync(wt, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    const fakeNpx = join(binDir, "npx");
    writeFileSync(fakeNpx, `#!/bin/sh\necho "$@" >> "${callsLog}"\nexit 0\n`);
    chmodSync(fakeNpx, 0o755);

    const r = spawnSync(process.execPath, [
      STAGE_RUNNER, "--stage", "step-typecheck",
      "--worktree", wt, "--log-dir", logs,
      "--touched", "packages/cli/test/queue.test.ts",
    ], { encoding: "utf8", env: { ...process.env, PATH: `${binDir}:${process.env["PATH"] ?? ""}` } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(readFileSync(callsLog, "utf8").trim(), "tsc --noEmit --project packages/cli/test/tsconfig.json");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hq6or: option validators reject malformed shas, missing step base, traversal/dash paths, and invalid reachingNone", () => {
  assert.deepEqual(handbackOptionProblems(BASE_HANDBACK), []);
  assert.deepEqual(handbackOptionProblems({ ...BASE_HANDBACK, reachingNone: true, reachingNoneReason: "docs only" }), []);
  assert.deepEqual(stepPackOptionProblems(BASE_STEP), []);

  /** @type {[HandbackOptionInput, RegExp][]} */
  const badHandback = [
    [{ label: `a${"b".repeat(55)}` }, /label must match/],
    [{ sha: "abc123" }, /sha must be a full 40-hex/],
    [{ base: "not-a-sha" }, /base must be a full 40-hex/],
    [{ worktree: "relative/path" }, /worktree must be an absolute path/],
    [{ dddReport: "report.json" }, /dddReport must be an absolute path/],
    [{ reaching: ["../escape.test.ts"] }, /safe repo-relative test path/],
    [{ reaching: ["-dash.test.ts"] }, /safe repo-relative test path/],
    [{ reaching: ["packages/daemon/src/server.ts"] }, /safe repo-relative test path/],
    [{ reachingNone: true }, /reachingNoneReason must be a non-empty string/],
    [{ reachingNone: true, reachingNoneReason: "docs", reaching: ["scripts/a.test.mjs"] }, /cannot be combined/],
  ];
  for (const [override, pattern] of badHandback) {
    const problems = handbackOptionProblems({ ...BASE_HANDBACK, ...override });
    assert.ok(problems.some((p) => pattern.test(p)), JSON.stringify({ override, problems }));
    assert.throws(() => buildHandbackGraph({ ...BASE_HANDBACK, ...override }), pattern);
  }

  /** @type {[StepPackOptionInput, RegExp][]} */
  const badStep = [
    [{ step: "part-1" }, /step must match/],
    [{ base: undefined }, /base must be a full 40-hex/],
    [{ base: "short" }, /base must be a full 40-hex/],
    [{ tests: [] }, /tests must list at least one/],
    [{ touched: [] }, /touched must list at least one/],
    [{ touched: ["/abs/file.ts"] }, /safe repo-relative path/],
    [{ touched: ["-evil.ts"] }, /safe repo-relative path/],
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
    buildHandbackGraph({ ...BASE_HANDBACK, reachingNone: true, reachingNoneReason: "docs only" }),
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

test("hq6or F002: censuses fails closed on malformed JSON, unpinned HEAD, empty stages; runTestList uses per-package cwd and rejects empty test files", () => {
  // Pure validators
  assert.equal(validateCensusOutput("NOT JSON", SHA).ok, false);
  assert.equal(validateCensusOutput(JSON.stringify({ ok: true, exitCode: 0, headBefore: SHA, headAfter: SHA, headPinned: false, headDrift: true, stages: [] }), SHA).ok, false);
  assert.equal(validateCensusOutput(JSON.stringify({
    ok: true,
    exitCode: 0,
    headBefore: SHA,
    headAfter: SHA,
    headPinned: true,
    headDrift: false,
    stages: [{ name: "daemon", status: "passed", exitCode: 0, summary: "1 passed", metrics: { testFiles: { passed: 1, failed: 0 }, tests: { passed: 2, failed: 0 } } }],
  }), SHA).ok, true);

  const grouped = groupTestFilesByRunner([
    "packages/daemon/test/seat-inventory-domain-values.test.ts",
    "packages/cli/test/queue.test.ts",
    "scripts/handback-check-graph.test.mjs",
  ]);
  assert.deepEqual(grouped.invalid, []);
  assert.deepEqual(grouped.groups, [
    { runner: "vitest", cwdRel: "packages/daemon", files: ["test/seat-inventory-domain-values.test.ts"] },
    { runner: "vitest", cwdRel: "packages/cli", files: ["test/queue.test.ts"] },
    { runner: "node", cwdRel: ".", files: ["scripts/handback-check-graph.test.mjs"] },
  ]);

  assert.equal(parseTestCountOutput("node", "TAP version 13\n# tests 0\n# pass 0\n# fail 0\n").ok, false);
  assert.equal(parseTestCountOutput("node", "TAP version 13\n# tests 2\n# pass 2\n# fail 0\n").ok, true);
  assert.equal(parseTestCountOutput("vitest", " Test Files  1 passed (1)\n      Tests  3 passed (3)\n").ok, true);
  assert.equal(parseTestCountOutput("vitest", "no summary here\n").ok, false);

  // Runner integration tests for censuses (kills M7) and runTestList
  const root = mkdtempSync(join(tmpdir(), "openrig-hq6or-f002-"));
  try {
    const wt = join(root, "wt");
    const logs = join(root, "logs");
    const binDir = join(root, "bin");
    mkdirSync(join(wt, "scripts"), { recursive: true });
    mkdirSync(join(wt, "packages", "daemon", "test"), { recursive: true });
    mkdirSync(binDir, { recursive: true });

    // 1. Malformed JSON from unit-check.mjs (even exit 0) MUST fail closed.
    writeFileSync(join(wt, "scripts", "unit-check.mjs"), 'process.stdout.write("NOT VALID JSON\\n");\n');
    const badJson = spawnSync(process.execPath, [
      STAGE_RUNNER, "--stage", "censuses", "--worktree", wt, "--log-dir", logs, "--expect-head", SHA,
    ], { encoding: "utf8" });
    assert.equal(badJson.status, 1, badJson.stdout + badJson.stderr);
    assert.match(badJson.stdout, /censuses JSON parse failed/);

    // 2. headPinned: false / empty stages MUST fail closed.
    writeFileSync(join(wt, "scripts", "unit-check.mjs"), `process.stdout.write(JSON.stringify({ ok: true, exitCode: 0, headBefore: "${SHA}", headAfter: "0000000000000000000000000000000000000000", headPinned: false, headDrift: true, stages: [] }));\n`);
    const badPin = spawnSync(process.execPath, [
      STAGE_RUNNER, "--stage", "censuses", "--worktree", wt, "--log-dir", logs, "--expect-head", SHA,
    ], { encoding: "utf8" });
    assert.equal(badPin.status, 1, badPin.stdout + badPin.stderr);
    assert.match(badPin.stdout, /headPinned must be true/);

    // 3. Valid pinned censuses JSON passes.
    const goodPayload = {
      ok: true,
      exitCode: 0,
      headBefore: SHA,
      headAfter: SHA,
      headPinned: true,
      headDrift: false,
      stages: [{ name: "daemon", status: "passed", exitCode: 0, summary: "1 passed", metrics: { testFiles: { passed: 1, failed: 0 }, tests: { passed: 5, failed: 0 } } }],
    };
    writeFileSync(join(wt, "scripts", "unit-check.mjs"), `process.stdout.write(${JSON.stringify(JSON.stringify(goodPayload))});\n`);
    const okCensus = spawnSync(process.execPath, [
      STAGE_RUNNER, "--stage", "censuses", "--worktree", wt, "--log-dir", logs, "--expect-head", SHA,
    ], { encoding: "utf8" });
    assert.equal(okCensus.status, 0, okCensus.stdout + okCensus.stderr);
    assert.match(okCensus.stdout, /censuses ok \(head=8c9ee42bd948, headPinned=true\)/);

    // 4. Empty .test.mjs file MUST fail closed (0 tests executed).
    writeFileSync(join(wt, "scripts", "empty.test.mjs"), "// no test() calls\n");
    const emptyTest = spawnSync(process.execPath, [
      STAGE_RUNNER, "--stage", "step-tests", "--worktree", wt, "--log-dir", logs, "--test", "scripts/empty.test.mjs",
    ], { encoding: "utf8" });
    assert.equal(emptyTest.status, 1, emptyTest.stdout + emptyTest.stderr);
    assert.match(emptyTest.stdout, /empty test file fails closed/);

    // 5. Daemon vitest test MUST run with cwd=<wt>/packages/daemon and package-relative path test/...
    const cwdCapture = join(root, "vitest-cwd.log");
    const fakeNpx = join(binDir, "npx");
    writeFileSync(fakeNpx, [
      "#!/bin/sh",
      `echo "CWD=$(pwd) ARGS=$*" > "${cwdCapture}"`,
      'echo " Test Files  1 passed (1)"',
      'echo "      Tests  1 passed (1)"',
      "exit 0",
    ].join("\n") + "\n");
    chmodSync(fakeNpx, 0o755);
    writeFileSync(join(wt, "packages", "daemon", "test", "cwd-fixture.test.ts"), "// stub\n");
    const pkgTest = spawnSync(process.execPath, [
      STAGE_RUNNER, "--stage", "step-tests", "--worktree", wt, "--log-dir", logs,
      "--test", "packages/daemon/test/cwd-fixture.test.ts",
    ], { encoding: "utf8", env: { ...process.env, PATH: `${binDir}:${process.env["PATH"] ?? ""}` } });
    assert.equal(pkgTest.status, 0, pkgTest.stdout + pkgTest.stderr);
    const recorded = readFileSync(cwdCapture, "utf8").trim();
    assert.ok(recorded.endsWith("/packages/daemon ARGS=vitest run test/cwd-fixture.test.ts"), recorded);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("7oxnt: reaching, step-tests and step-red run repo script tests in the environment npm run test:repo gives them", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-7oxnt-env-"));
  try {
    const wt = join(root, "wt");
    const logs = join(root, "logs");
    const seatBin = join(root, "home", "rig-bin");
    mkdirSync(join(wt, "scripts"), { recursive: true });
    mkdirSync(seatBin, { recursive: true });
    const git = (/** @type {string[]} */ ...args) => {
      const r = spawnSync("git", args, { cwd: wt, env: hermeticGitEnv(), encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    git("init", "-q");
    writeFileSync(join(wt, "scripts", "env.test.mjs"), "// the environment test comes with the next commit\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    const baseSha = git("rev-parse", "HEAD");
    writeFileSync(join(wt, "scripts", "env.test.mjs"), [
      'import test from "node:test"; import assert from "node:assert/strict";',
      'test("tsx cache", () => { assert.equal(process.env.TSX_DISABLE_CACHE, "1"); });',
      `test("seat PATH", () => { assert.equal(process.env.PATH.split(":").includes(${JSON.stringify(seatBin)}), false); });`,
      "",
    ].join("\n"));
    git("add", ".");
    git("commit", "-q", "-m", "environment test");
    const headSha = git("rev-parse", "HEAD");
    // A seat's own shell: its PATH head is there and the cache variable is not.
    /** @type {NodeJS.ProcessEnv} */
    const callerEnv = { ...process.env, PATH: `${seatBin}:${process.env["PATH"] ?? ""}` };
    delete callerEnv["TSX_DISABLE_CACHE"];
    const stageIn = (/** @type {NodeJS.ProcessEnv} */ env, /** @type {string[]} */ ...args) => spawnSync(process.execPath, [
      STAGE_RUNNER, "--worktree", wt, "--log-dir", logs, "--stage", ...args,
    ], { encoding: "utf8", env });

    const reaching = stageIn(callerEnv, "reaching", "--base", baseSha, "--expect-head", headSha);
    assert.equal(reaching.status, 0, reaching.stdout + reaching.stderr);
    // A value the caller set does not win either.
    const stepTests = stageIn({ ...callerEnv, TSX_DISABLE_CACHE: "0" }, "step-tests", "--test", "scripts/env.test.mjs");
    assert.equal(stepTests.status, 0, stepTests.stdout + stepTests.stderr);
    // A test that fails only for want of that environment must not count as red.
    const stepRed = stageIn(callerEnv, "step-red", "--base", baseSha, "--skip-build", "--test", "scripts/env.test.mjs", "--touched", "scripts/env.test.mjs");
    assert.equal(stepRed.status, 1, stepRed.stdout + stepRed.stderr);
    assert.match(stepRed.stdout, /already passed green before edit/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("7oxnt: npm run test:repo exports the same variables the hand-back stages set", () => {
  const { scripts } = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  const exported = Object.entries(REPO_TEST_VARIABLES).map(([name, value]) => `export ${name}=${value} && `).join("");
  assert.notEqual(exported, "");
  assert.ok(scripts["test:repo"].startsWith(exported), scripts["test:repo"]);
});

test("hq6or F003: diff-based reaching discovery finds transitive imports + references, fails closed on empty diff, and validates --reaching-none", () => {
  // Pure discovery unit test
  const files = [
    { path: "packages/daemon/src/domain/a.ts", content: "export const A = 1;\n" },
    { path: "packages/daemon/src/application/b.ts", content: 'import { A } from "../domain/a.js";\nexport const B = A + 1;\n' },
    { path: "packages/daemon/test/b.test.ts", content: 'import { B } from "../src/application/b.js";\nconsole.log(B);\n' },
    { path: "scripts/tool-runner.mjs", content: "console.log('run');\n" },
    { path: "scripts/tool-runner.test.mjs", content: 'const SCRIPT = "scripts/tool-runner.mjs";\n' },
    { path: "packages/cli/test/unrelated.test.ts", content: "export {};\n" },
  ];
  const byImport = discoverReachingTests(["packages/daemon/src/domain/a.ts"], files);
  assert.deepEqual(byImport.reaching, ["packages/daemon/test/b.test.ts"]);
  assert.match(byImport.reasons["packages/daemon/test/b.test.ts"] ?? "", /^import\(/);

  const byRef = discoverReachingTests(["scripts/tool-runner.mjs"], files);
  assert.deepEqual(byRef.reaching, ["scripts/tool-runner.test.mjs"]);
  assert.match(byRef.reasons["scripts/tool-runner.test.mjs"] ?? "", /^reference\(/);

  const docsOnly = discoverReachingTests(["docs/notes.md"], files);
  assert.deepEqual(docsOnly.reaching, []);

  // Live temp git repo test
  const root = mkdtempSync(join(tmpdir(), "openrig-hq6or-f003-"));
  try {
    const wt = join(root, "wt");
    const logs = join(root, "logs");
    mkdirSync(join(wt, "scripts"), { recursive: true });
    mkdirSync(join(wt, "docs"), { recursive: true });
    const git = (/** @type {string[]} */ ...args) => {
      const r = spawnSync("git", args, { cwd: wt, env: hermeticGitEnv(), encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    git("init", "-q");
    writeFileSync(join(wt, "scripts", "calc.mjs"), "export function add(a, b) { return a + b; }\n");
    writeFileSync(
      join(wt, "scripts", "calc.test.mjs"),
      'import test from "node:test"; import assert from "node:assert/strict"; import { add } from "./calc.mjs"; test("add", () => { assert.equal(add(1, 2), 3); });\n',
    );
    git("add", ".");
    git("commit", "-q", "-m", "base");
    const baseSha = git("rev-parse", "HEAD");

    // Commit 1: docs-only diff -> auto fails closed; explicit --reaching-none passes.
    writeFileSync(join(wt, "docs", "note.md"), "# Note\n");
    git("add", "docs/note.md");
    git("commit", "-q", "-m", "docs");
    const docsSha = git("rev-parse", "HEAD");

    const docsAutoFail = spawnSync(process.execPath, [
      STAGE_RUNNER, "--stage", "reaching", "--worktree", wt, "--log-dir", logs,
      "--base", baseSha, "--expect-head", docsSha,
    ], { encoding: "utf8" });
    assert.equal(docsAutoFail.status, 1, docsAutoFail.stdout + docsAutoFail.stderr);
    assert.match(docsAutoFail.stdout, /0 reaching tests discovered/);

    const docsNoneOk = spawnSync(process.execPath, [
      STAGE_RUNNER, "--stage", "reaching", "--worktree", wt, "--log-dir", logs,
      "--base", baseSha, "--expect-head", docsSha,
      "--reaching-none", "--reaching-none-reason", "docs-only update",
    ], { encoding: "utf8" });
    assert.equal(docsNoneOk.status, 0, docsNoneOk.stdout + docsNoneOk.stderr);
    assert.match(docsNoneOk.stdout, /reaching: none \(explicit; reason=docs-only update/);

    // Commit 2: edit scripts/calc.mjs -> auto discovers & runs scripts/calc.test.mjs; --reaching-none is REFUSED!
    writeFileSync(join(wt, "scripts", "calc.mjs"), "export function add(a, b) { return Number(a) + Number(b); }\n");
    git("add", "scripts/calc.mjs");
    git("commit", "-q", "-m", "code");
    const codeSha = git("rev-parse", "HEAD");

    const falseNone = spawnSync(process.execPath, [
      STAGE_RUNNER, "--stage", "reaching", "--worktree", wt, "--log-dir", logs,
      "--base", docsSha, "--expect-head", codeSha,
      "--reaching-none", "--reaching-none-reason", "trying to skip",
    ], { encoding: "utf8" });
    assert.equal(falseNone.status, 1, falseNone.stdout + falseNone.stderr);
    assert.match(falseNone.stdout, /--reaching-none refused/);

    const autoDiscovered = spawnSync(process.execPath, [
      STAGE_RUNNER, "--stage", "reaching", "--worktree", wt, "--log-dir", logs,
      "--base", docsSha, "--expect-head", codeSha,
    ], { encoding: "utf8" });
    assert.equal(autoDiscovered.status, 0, autoDiscovered.stdout + autoDiscovered.stderr);
    assert.match(autoDiscovered.stdout, /scripts\/calc\.test\.mjs \(import\(scripts\/calc\.mjs/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hq6or F004: step-red catches already-green tests before edit and passes genuine red->green TDD steps", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-hq6or-f004-"));
  try {
    const wt = join(root, "wt");
    const logs = join(root, "logs");
    mkdirSync(join(wt, "scripts"), { recursive: true });
    const git = (/** @type {string[]} */ ...args) => {
      const r = spawnSync("git", args, { cwd: wt, env: hermeticGitEnv(), encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    git("init", "-q");
    writeFileSync(join(wt, "scripts", "greeter.mjs"), 'export function greet(name) { return `hi ${name}`; }\n');
    writeFileSync(
      join(wt, "scripts", "greeter.test.mjs"),
      'import test from "node:test"; import assert from "node:assert/strict"; import { greet } from "./greeter.mjs"; test("greet", () => { assert.equal(greet("world"), "hi world"); });\n',
    );
    git("add", ".");
    git("commit", "-q", "-m", "base");
    const baseSha = git("rev-parse", "HEAD");

    // 1. Already-green test at base MUST be caught by step-red (exit 1)!
    const alreadyGreen = spawnSync(process.execPath, [
      STAGE_RUNNER, "--stage", "step-red", "--worktree", wt, "--log-dir", logs,
      "--base", baseSha, "--skip-build",
      "--test", "scripts/greeter.test.mjs",
      "--touched", "scripts/greeter.mjs", "--touched", "scripts/greeter.test.mjs",
    ], { encoding: "utf8" });
    assert.equal(alreadyGreen.status, 1, alreadyGreen.stdout + alreadyGreen.stderr);
    assert.match(alreadyGreen.stdout, /already passed green before edit/);

    // 2. Genuine TDD edit: test expects new behavior ("hello world!") that fails at base and passes after edit.
    writeFileSync(join(wt, "scripts", "greeter.mjs"), 'export function greet(name) { return `hello ${name}!`; }\n');
    writeFileSync(
      join(wt, "scripts", "greeter.test.mjs"),
      'import test from "node:test"; import assert from "node:assert/strict"; import { greet } from "./greeter.mjs"; test("greet", () => { assert.equal(greet("world"), "hello world!"); });\n',
    );
    const genuineRed = spawnSync(process.execPath, [
      STAGE_RUNNER, "--stage", "step-red", "--worktree", wt, "--log-dir", logs,
      "--base", baseSha, "--skip-build",
      "--test", "scripts/greeter.test.mjs",
      "--touched", "scripts/greeter.mjs", "--touched", "scripts/greeter.test.mjs",
    ], { encoding: "utf8" });
    assert.equal(genuineRed.status, 0, genuineRed.stdout + genuineRed.stderr);
    assert.match(genuineRed.stdout, /step-red ok: named test\(s\) failed red at base/);

    const genuineGreen = spawnSync(process.execPath, [
      STAGE_RUNNER, "--stage", "step-tests", "--worktree", wt, "--log-dir", logs,
      "--test", "scripts/greeter.test.mjs",
    ], { encoding: "utf8" });
    assert.equal(genuineGreen.status, 0, genuineGreen.stdout + genuineGreen.stderr);

    // 3. Missing test file in --test MUST fail closed (cannot falsely satisfy step-red).
    const missingTest = spawnSync(process.execPath, [
      STAGE_RUNNER, "--stage", "step-red", "--worktree", wt, "--log-dir", logs,
      "--base", baseSha, "--skip-build",
      "--test", "scripts/does-not-exist.test.mjs",
      "--touched", "scripts/greeter.mjs",
    ], { encoding: "utf8" });
    assert.equal(missingTest.status, 2, missingTest.stdout + missingTest.stderr);
    assert.match(missingTest.stdout, /missing|does not exist/);

    // 4. Traversal / non-test path in --test MUST be rejected before archive/copyFileSync.
    writeFileSync(join(root, "escape.test.mjs"), "console.log('outside');\n");
    const traversalTest = spawnSync(process.execPath, [
      STAGE_RUNNER, "--stage", "step-red", "--worktree", wt, "--log-dir", logs,
      "--base", baseSha, "--skip-build",
      "--test", "../escape.test.mjs",
      "--touched", "scripts/greeter.mjs",
    ], { encoding: "utf8" });
    assert.equal(traversalTest.status, 2, traversalTest.stdout + traversalTest.stderr);
    assert.match(traversalTest.stdout, /invalid test path/);

    const nonTestPath = spawnSync(process.execPath, [
      STAGE_RUNNER, "--stage", "step-red", "--worktree", wt, "--log-dir", logs,
      "--base", baseSha, "--skip-build",
      "--test", "scripts/greeter.mjs",
      "--touched", "scripts/greeter.mjs",
    ], { encoding: "utf8" });
    assert.equal(nonTestPath.status, 2, nonTestPath.stdout + nonTestPath.stderr);
    assert.match(nonTestPath.stdout, /invalid test path/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hq6or N1 + M8: lint stage runs eslint+shell+python in order and SIGTERM cleans up spawned child process group", async () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-hq6or-n1-"));
  try {
    const wt = join(root, "wt");
    const logs = join(root, "logs");
    const binDir = join(root, "bin");
    const npmCalls = join(root, "npm-calls.log");
    mkdirSync(wt, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    const fakeNpm = join(binDir, "npm");
    writeFileSync(fakeNpm, `#!/bin/sh\necho "$@" >> "${npmCalls}"\nif [ "$2" = "$FAIL_SCRIPT" ]; then exit 7; fi\nexit 0\n`);
    chmodSync(fakeNpm, 0o755);

    const lintEnv = { ...process.env, PATH: `${binDir}:${process.env["PATH"] ?? ""}` };
    const fullLint = spawnSync(process.execPath, [
      STAGE_RUNNER, "--stage", "lint", "--worktree", wt, "--log-dir", logs,
    ], { encoding: "utf8", env: lintEnv });
    assert.equal(fullLint.status, 0, fullLint.stdout + fullLint.stderr);
    assert.deepEqual(readFileSync(npmCalls, "utf8").trim().split("\n"), [
      "run lint:eslint",
      "run lint:shell",
      "run lint:python",
    ]);

    rmSync(npmCalls);
    const failShell = spawnSync(process.execPath, [
      STAGE_RUNNER, "--stage", "lint", "--worktree", wt, "--log-dir", logs,
    ], { encoding: "utf8", env: { ...lintEnv, FAIL_SCRIPT: "lint:shell" } });
    assert.equal(failShell.status, 7);
    assert.deepEqual(readFileSync(npmCalls, "utf8").trim().split("\n"), [
      "run lint:eslint",
      "run lint:shell",
    ]);

    // Process-group cleanup on SIGTERM (POSIX): grandchild sleeper must be killed with parent.
    if (process.platform !== "win32") {
      const pidFile = join(root, "grandchild.pid");
      writeFileSync(fakeNpm, [
        "#!/bin/sh",
        `"${process.execPath}" -e "setTimeout(() => {}, 30000)" &`,
        `echo $! > "${pidFile}"`,
        "wait",
      ].join("\n") + "\n");
      chmodSync(fakeNpm, 0o755);

      const child = spawn(process.execPath, [
        STAGE_RUNNER, "--stage", "build", "--worktree", wt, "--log-dir", logs,
      ], { env: lintEnv, stdio: "ignore" });

      // Wait up to 3s for grandchild pid file.
      const deadline = Date.now() + 3000;
      while (!existsSync(pidFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(existsSync(pidFile), "grandchild pid file was not written");
      const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
      assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);

      const tKill = Date.now();
      child.kill("SIGTERM");
      const closedInTime = await Promise.race([
        new Promise((r) => child.on("close", () => r(true))),
        new Promise((r) => setTimeout(() => r(false), 3000)),
      ]);
      // Give kernel a brief moment to reap the process group.
      await new Promise((r) => setTimeout(r, 150));
      let stillAlive = false;
      try {
        process.kill(grandchildPid, 0);
        stillAlive = true;
      } catch {
        stillAlive = false;
      }
      if (stillAlive) {
        try {
          process.kill(grandchildPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      if (!closedInTime) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      assert.equal(closedInTime, true, `run-handback-check did not exit promptly on SIGTERM (${Date.now() - tKill}ms)`);
      assert.equal(stillAlive, false, `grandchild pid ${grandchildPid} survived SIGTERM halt`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hq6or stage runner: verify-head and ddd-diff fail closed on drift, dirty tree, stale sha, and error findings", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-hq6or-stage-"));
  try {
    const wt = join(root, "wt");
    const logs = join(root, "logs");
    mkdirSync(wt, { recursive: true });
    const git = (/** @type {string[]} */ ...args) => {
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

    const dddStale = spawnSync(process.execPath, [
      STAGE_RUNNER, "--stage", "ddd-diff", "--worktree", wt, "--log-dir", logs,
      "--expect-head", wrong, "--base", BASE_SHA, "--ddd-report", goodReport, "--ddd-validator", fakeValidator,
    ], { encoding: "utf8" });
    assert.equal(dddStale.status, 1);
    assert.match(dddStale.stdout, /does not match --expect-head/);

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
      "--ddd-report", join(root, "ddd.json"),
    ], { encoding: "utf8" });
    assert.equal(printed.status, 0, printed.stderr);
    assert.equal(JSON.parse(printed.stdout).graph_id, "hq6or-handback");

    const ran = spawnSync(process.execPath, [
      GRAPH_CLI, "run",
      "--label", "hq6or", "--sha", SHA, "--base", BASE_SHA, "--worktree", wt, "--log-dir", logDir,
      "--ddd-report", join(root, "ddd.json"),
    ], { encoding: "utf8", env: { PATH: `${binDir}:${process.env["PATH"] ?? ""}` } });
    assert.equal(ran.status, 0, ran.stdout + ran.stderr);
    assert.match(ran.stdout, /^graph hq6or-handback exit=0 /m);
    assert.match(ran.stdout, /^inspect: rig graph inspect hq6or-handback$/m);
    assert.ok(existsSync(join(logDir, "graph-handback.json")));
    assert.ok(existsSync(join(logDir, "graph-handback.out")));

    const reuse = spawnSync(process.execPath, [
      GRAPH_CLI, "run",
      "--label", "hq6or", "--sha", SHA, "--base", BASE_SHA, "--worktree", wt, "--log-dir", logDir,
      "--ddd-report", join(root, "ddd.json"),
    ], { encoding: "utf8", env: { PATH: `${binDir}:${process.env["PATH"] ?? ""}` } });
    assert.equal(reuse.status, 2);
    assert.match(reuse.stderr, /is not empty/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hq6or live EDG proof: deliberately failing step halts (exit 2), resumes cleanly (exit 0) keeping passed receipt, and is inspectable", async () => {
  const cliDist = join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  if (!existsSync(cliDist)) {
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

    const env = { ...process.env, OPENRIG_HOME: openRigHome, PATH: `${binDir}:${process.env["PATH"] ?? ""}` };

    const first = spawnSync("rig", ["graph", "run", "--file", specFile], { cwd: wt, env, encoding: "utf8" });
    assert.equal(first.status, 2, first.stdout + first.stderr);
    assert.match(first.stdout + first.stderr, /step-lint/);
    assert.equal(readFileSync(counterFile, "utf8").trim(), "1");

    writeFileSync(gateFile, "fixed\n");
    const resumed = spawnSync("rig", ["graph", "resume", "hq6or-live-halt-resume", "--from", "step-lint"], { cwd: wt, env, encoding: "utf8" });
    assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
    assert.equal(readFileSync(counterFile, "utf8").trim(), "1");

    const inspected = spawnSync("rig", ["graph", "inspect", "hq6or-live-halt-resume", "--json"], { cwd: wt, env, encoding: "utf8" });
    assert.equal(inspected.status, 0, inspected.stdout + inspected.stderr);
    const parsed = JSON.parse(inspected.stdout);
    assert.equal(parsed.status, "complete");
    assert.equal(parsed.graphId ?? parsed.graph_id, "hq6or-live-halt-resume");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hq6or paired token comparison + M12 CLI validation: enforces TaskTokenLedger rules, refuses bypass provenance, validates CLI flags", () => {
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
      uncachedInputTokens: 400,
      outputTokensIncludingReasoning: 801,
      cacheReadTokens: 30000,
      cacheWriteTokens: "unmeasured",
      turns: 3,
      costTotalUsd: 0.18,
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
  assert.equal(report.columns.cacheWriteTokens.savingPct, "unmeasured");
  assert.equal(report.columns.cacheWriteTokens.meetsTarget, "unmeasured");
  assert.equal(report.turns.savingPct, 70);
  assert.equal(report.costUsd.savingPct, 64);
  assert.equal(report.costUsd.meetsTarget, true);

  const md = formatPairedTokenMarkdown(report);
  for (const col of TOKEN_COLUMNS) assert.match(md, new RegExp(`\`${col}\``));
  assert.match(md, /target >= 60%/);

  const fakeBypassPair = {
    ...validPair,
    withGraph: { ...validPair.withGraph, source: "edg-bypass-count" },
  };
  assert.throws(() => comparePairedHandbackTokens([fakeBypassPair]), /cannot use bypass\/certificate\/estimated provenance/);

  const root = mkdtempSync(join(tmpdir(), "openrig-hq6or-tok-"));
  try {
    const file = join(root, "pairs.json");
    writeFileSync(file, JSON.stringify({ pairs: [validPair] }));
    const okJson = spawnSync(process.execPath, [TOKEN_CLI, "--input", file, "--format", "json"], { encoding: "utf8" });
    assert.equal(okJson.status, 0, okJson.stderr);
    assert.equal(JSON.parse(okJson.stdout).pairCount, 1);

    const okMd = spawnSync(process.execPath, [TOKEN_CLI, "--input", file, "--format", "markdown", "--target-pct", "40"], { encoding: "utf8" });
    assert.equal(okMd.status, 0, okMd.stderr);
    assert.match(okMd.stdout, /target >= 40%/);

    // M12: CLI arg validation must reject bad format, missing input, unknown flag, and invalid target-pct.
    const badFmt = spawnSync(process.execPath, [TOKEN_CLI, "--input", file, "--format", "csv"], { encoding: "utf8" });
    assert.equal(badFmt.status, 2);
    assert.match(badFmt.stderr, /--format must be json or markdown/);

    const missingIn = spawnSync(process.execPath, [TOKEN_CLI], { encoding: "utf8" });
    assert.equal(missingIn.status, 2);
    assert.match(missingIn.stderr, /usage: handback-token-compare\.mjs --input/);

    const unknownFlag = spawnSync(process.execPath, [TOKEN_CLI, "--bogus", "1"], { encoding: "utf8" });
    assert.equal(unknownFlag.status, 2);
    assert.match(unknownFlag.stderr, /unknown argument/);

    const badPct = spawnSync(process.execPath, [TOKEN_CLI, "--input", file, "--target-pct", "0"], { encoding: "utf8" });
    assert.equal(badPct.status, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
