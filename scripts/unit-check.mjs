#!/usr/bin/env node
// Deterministic, blocking preflight receipt runner for OpenRig units.
// Runs requested build/lint/test/census checks in order under a scrubbed env
// (no OPENRIG_* or RIGGED_* leaks), pins HEAD and clean-tree state before and
// after the run, and prints one exact markdown or JSON receipt.
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(SCRIPT_DIR, "..");

/** The packages whose test trees hold census set members (workspaces-xyps6: cli and tui joined daemon). */
export const CENSUS_PACKAGES = ["daemon", "cli", "tui"];

/** The census set (jims-team CULTURE, "Where the full suite runs"): in packages/{daemon,cli,tui}/test, every *census*.test.ts,
 *  every *-wiring.test.ts and fork-hexagonal-boundary.test.ts. workspaces-d0dsu: the -wiring files were missing here. */
export function isCensusSetMember(name) {
  if (!name.endsWith(".test.ts")) return false;
  return name.includes("census") || name.endsWith("-wiring.test.ts") || name === "fork-hexagonal-boundary.test.ts";
}

/** Discover the census set of the requested tree, per package, as test/<name> paths for that package's vitest run. */
export function discoverCensuses(repoRoot) {
  const out = {};
  for (const pkg of CENSUS_PACKAGES) {
    const dir = join(repoRoot, "packages", pkg, "test");
    const files = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() || entry.isSymbolicLink());
    const members = files.filter((entry) => isCensusSetMember(entry.name));
    if (!members.some((entry) => entry.name.includes("census"))) throw new Error(`no ${pkg} census tests found in ${dir}`);
    out[pkg] = members.map((entry) => `test/${entry.name}`).sort();
  }
  return out;
}

const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, "g");

const LIST_FLAGS = new Map([
  ["--daemon", "daemon"],
  ["--cli", "cli"],
  ["--tui", "tui"],
  ["--node", "node"],
]);

const VITEST_STAGES = new Set(["daemon", "cli", "tui"]);

const PACKAGE_PREFIXES = new Map([
  ["daemon", "packages/daemon/"],
  ["cli", "packages/cli/"],
  ["tui", "packages/tui/"],
]);

/** Remove ANSI CSI escape codes so log parsers work regardless of color settings. */
export function stripAnsi(text) {
  return String(text ?? "").replace(ANSI_ESCAPE, "");
}

function normalizeFileArg(bucket, raw) {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`--${bucket} received an empty file path`);
  }
  const prefix = PACKAGE_PREFIXES.get(bucket);
  if (prefix && trimmed.startsWith(prefix)) {
    return trimmed.slice(prefix.length);
  }
  return trimmed;
}

function appendUnique(target, items) {
  for (const item of items) {
    if (!target.includes(item)) target.push(item);
  }
}

function splitFileToken(bucket, token) {
  const parts = token.split(",");
  const files = [];
  for (const part of parts) {
    files.push(normalizeFileArg(bucket, part));
  }
  return files;
}

const BOOLEAN_FLAGS = new Map([
  ["--help", "help"],
  ["-h", "help"],
  ["--skip-build", "skipBuild"],
  ["--skip-lint", "skipLint"],
  ["--censuses", "censuses"],
  ["--json", "json"],
]);

function consumeInlineListFlag(opts, arg) {
  const eqIndex = arg.indexOf("=");
  if (eqIndex <= 0) return false;
  const bucket = LIST_FLAGS.get(arg.slice(0, eqIndex));
  if (!bucket) return false;
  appendUnique(opts[bucket], splitFileToken(bucket, arg.slice(eqIndex + 1)));
  return true;
}

/**
 * Parse CLI arguments for `unit-check`.
 * Supports repeatable, comma-separated, `=value`, and multi-value list flags.
 */
export function parseArgs(argv) {
  const opts = {
    skipBuild: false,
    skipLint: false,
    daemon: [],
    cli: [],
    tui: [],
    node: [],
    censuses: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const boolKey = BOOLEAN_FLAGS.get(arg);
    if (boolKey) {
      opts[boolKey] = true;
      continue;
    }
    if (consumeInlineListFlag(opts, arg)) continue;

    const bucket = LIST_FLAGS.get(arg);
    if (!bucket) throw new Error(`Unknown argument: ${arg}`);

    let consumed = 0;
    while (i + 1 < argv.length && !argv[i + 1].startsWith("-")) {
      i += 1;
      consumed += 1;
      appendUnique(opts[bucket], splitFileToken(bucket, argv[i]));
    }
    if (consumed === 0) throw new Error(`${arg} requires at least one file path`);
  }

  return opts;
}

/**
 * Return a copy of `env` with every `OPENRIG_*` and `RIGGED_*` variable removed
 * by case-sensitive prefix match (including non-identifier names).
 */
export function scrubEnv(env = process.env) {
  const clean = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (k.startsWith("OPENRIG_") || k.startsWith("RIGGED_")) continue;
    clean[k] = v;
  }
  return clean;
}

/**
 * Extract machine counts from `npm run lint` output:
 * - `daemon test type-check`: errors, allowlisted files, cast escapes
 * - `lint:eslint`: recorded debt findings and files
 */
export function parseLintCounts(output) {
  const plain = stripAnsi(output);
  const daemonMatch = plain.match(
    /daemon test type-check:\s*(\d+)\s+errors?,\s*none above baseline\s*\((\d+)\s+files?\s+allowlisted\);\s*(\d+)\s+cast escapes?,\s*none above baseline/,
  );
  const eslintMatch = plain.match(
    /lint:eslint:\s*recorded debt\s+(\d+)\s+findings?\s+in\s+(\d+)\s+files?/,
  );

  const daemonTestErrors = daemonMatch ? Number(daemonMatch[1]) : null;
  const daemonTestAllowlistedFiles = daemonMatch ? Number(daemonMatch[2]) : null;
  const daemonTestCastEscapes = daemonMatch ? Number(daemonMatch[3]) : null;
  const eslintDebtFindings = eslintMatch ? Number(eslintMatch[1]) : null;
  const eslintDebtFiles = eslintMatch ? Number(eslintMatch[2]) : null;

  const parts = [];
  if (daemonMatch) {
    parts.push(
      `daemon-tests: ${daemonTestErrors} errors (${daemonTestAllowlistedFiles} allowlisted), ${daemonTestCastEscapes} casts`,
    );
  }
  if (eslintMatch) {
    parts.push(`eslint debt: ${eslintDebtFindings} findings in ${eslintDebtFiles} files`);
  }

  return {
    daemonTestErrors,
    daemonTestAllowlistedFiles,
    daemonTestCastEscapes,
    eslintDebtFindings,
    eslintDebtFiles,
    summary: parts.join("; "),
  };
}

function parseVitestCountLine(detail) {
  const pick = (label) => {
    const match = detail.match(new RegExp(`\\b(\\d+)\\s+${label}\\b`));
    return match ? Number(match[1]) : 0;
  };
  const totalMatch = detail.match(/\((\d+)\)\s*$/);
  return {
    passed: pick("passed"),
    failed: pick("failed"),
    skipped: pick("skipped"),
    todo: pick("todo"),
    total: totalMatch ? Number(totalMatch[1]) : 0,
    raw: detail,
  };
}

/** Extract `Test Files` and `Tests` summary lines and counts from Vitest output. */
export function parseVitestSummary(output) {
  const plain = stripAnsi(output);
  let testFilesRaw = null;
  let testsRaw = null;

  for (const line of plain.split(/\r?\n/)) {
    const filesMatch = line.match(/^\s*Test Files\s+(.+?)\s*$/);
    if (filesMatch) testFilesRaw = filesMatch[1];
    const testsMatch = line.match(/^\s*Tests\s+(.+?)\s*$/);
    if (testsMatch) testsRaw = testsMatch[1];
  }

  const testFiles = testFilesRaw ? parseVitestCountLine(testFilesRaw) : null;
  const tests = testsRaw ? parseVitestCountLine(testsRaw) : null;

  const parts = [];
  if (testFilesRaw) parts.push(`Test Files: ${testFilesRaw}`);
  if (testsRaw) parts.push(`Tests: ${testsRaw}`);

  return {
    testFilesLine: testFilesRaw,
    testsLine: testsRaw,
    testFiles,
    tests,
    summary: parts.join("; "),
  };
}

/** How many failing tests a receipt names per stage; the rest are counted (workspaces-me2ri). */
export const FAILED_TESTS_CAP = 20;

/**
 * The failing tests in Vitest's default-reporter output, in order (Vitest prints each failing test once): each ` FAIL  <file> > <title>` line,
 * and ` FAIL  <file> [ <file> ]` for a file that failed to load (title null).
 */
export function parseVitestFailedTests(output) {
  const found = [];
  for (const line of stripAnsi(output).split(/\r?\n/)) {
    const match = line.match(/^\s*FAIL\s+(\S+)\s+(?:>\s+(.+?)|\[\s*\S+\s*\])\s*$/);
    if (!match) continue;
    found.push({ file: match[1], title: match[2] ?? null });
  }
  return found;
}

/** Extract `tests`, `pass`, `fail`, etc. summary lines from `node --test` output. */
export function parseNodeTestSummary(output) {
  const plain = stripAnsi(output);
  const counts = {
    tests: null,
    suites: null,
    pass: null,
    fail: null,
    cancelled: null,
    skipped: null,
    todo: null,
  };

  for (const line of plain.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:ℹ|#)\s+(tests|suites|pass|fail|cancelled|skipped|todo)\s+(\d+)\s*$/);
    if (match) {
      counts[match[1]] = Number(match[2]);
    }
  }

  const parts = [];
  if (counts.tests !== null) parts.push(`tests ${counts.tests}`);
  if (counts.pass !== null) parts.push(`pass ${counts.pass}`);
  if (counts.fail !== null) parts.push(`fail ${counts.fail}`);
  if (counts.skipped) parts.push(`skipped ${counts.skipped}`);
  if (counts.cancelled) parts.push(`cancelled ${counts.cancelled}`);
  if (counts.todo) parts.push(`todo ${counts.todo}`);

  return {
    ...counts,
    summary: parts.join(", "),
  };
}

function parsePorcelainStatus(stdout) {
  const lines = String(stdout ?? "")
    .split(/\r?\n/)
    .filter((line) => line.length > 0);
  return {
    clean: lines.length === 0,
    lines,
  };
}

function lastNonEmptyLine(output) {
  const lines = stripAnsi(output)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.length > 0 ? lines[lines.length - 1] : "";
}

function firstNonEmptyLine(output) {
  const lines = stripAnsi(output)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.length > 0 ? lines[0] : "";
}

function spawnAllowedCommand(command, args, options) {
  if (command === "git") return spawn("git", args, options);
  if (command === "npm") return spawn("npm", args, options);
  if (command === "npx") return spawn("npx", args, options);
  if (command === process.execPath || command === "node") {
    return spawn(process.execPath, args, options);
  }
  throw new Error(`Refusing disallowed command: ${command}`);
}

function defaultRunCommand({ command, args, cwd, env }) {
  return new Promise((resolveRun) => {
    const stdoutChunks = [];
    const stderrChunks = [];
    const child = spawnAllowedCommand(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolveRun({
        exitCode: result.exitCode,
        signal: result.signal ?? null,
        error: result.error ?? null,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    };
    child.on("error", (err) => finish({ exitCode: 1, error: err.message }));
    child.on("close", (code, signal) => {
      const exitCode = signal || typeof code !== "number" ? 1 : code;
      finish({ exitCode, signal: signal ?? null });
    });
  });
}

function normalizeOptions(rawOpts = {}) {
  const daemon = [];
  for (const file of rawOpts.daemon ?? []) {
    appendUnique(daemon, [normalizeFileArg("daemon", file)]);
  }
  const cli = [];
  for (const file of rawOpts.cli ?? []) {
    appendUnique(cli, [normalizeFileArg("cli", file)]);
  }
  const tui = [];
  for (const file of rawOpts.tui ?? []) {
    appendUnique(tui, [normalizeFileArg("tui", file)]);
  }
  const nodeFiles = [];
  for (const file of rawOpts.node ?? []) {
    appendUnique(nodeFiles, [normalizeFileArg("node", file)]);
  }
  return {
    skipBuild: Boolean(rawOpts.skipBuild),
    skipLint: Boolean(rawOpts.skipLint),
    daemon,
    cli,
    tui,
    node: nodeFiles,
    censuses: Boolean(rawOpts.censuses),
    json: Boolean(rawOpts.json),
  };
}

function buildStagePlan(opts, repoRoot) {
  const plan = [];
  if (!opts.skipBuild) {
    plan.push({
      name: "build",
      command: "npm",
      args: ["run", "build"],
      cwd: repoRoot,
      files: [],
    });
  }
  if (!opts.skipLint) {
    plan.push({
      name: "lint",
      command: "npm",
      args: ["run", "lint"],
      cwd: repoRoot,
      files: [],
    });
  }
  if (opts.node.length > 0) {
    plan.push({
      name: "node",
      command: process.execPath,
      args: ["--test", ...opts.node],
      cwd: repoRoot,
      files: [...opts.node],
    });
  }
  if (opts.daemon.length > 0) {
    plan.push({
      name: "daemon",
      command: "npx",
      args: ["vitest", "run", ...opts.daemon],
      cwd: join(repoRoot, "packages", "daemon"),
      files: [...opts.daemon],
    });
  }
  if (opts.cli.length > 0) {
    plan.push({
      name: "cli",
      command: "npx",
      args: ["vitest", "run", ...opts.cli],
      cwd: join(repoRoot, "packages", "cli"),
      files: [...opts.cli],
    });
  }
  if (opts.tui.length > 0) {
    plan.push({
      name: "tui",
      command: "npx",
      args: ["vitest", "run", ...opts.tui],
      cwd: join(repoRoot, "packages", "tui"),
      files: [...opts.tui],
    });
  }
  return plan;
}

function summarizeStage(stageName, exitCode, combinedOutput, error) {
  let metrics = null;
  let parsedSummary = "";

  if (stageName === "lint") {
    metrics = parseLintCounts(combinedOutput);
    parsedSummary = metrics.summary;
  } else if (stageName === "node") {
    metrics = parseNodeTestSummary(combinedOutput);
    parsedSummary = metrics.summary;
  } else if (stageName === "daemon" || stageName === "cli" || stageName === "tui") {
    metrics = parseVitestSummary(combinedOutput);
    parsedSummary = metrics.summary;
  }

  if (parsedSummary) {
    return { metrics, summary: parsedSummary };
  }
  if (exitCode === 0) {
    return { metrics, summary: "ok" };
  }
  const detail = error || lastNonEmptyLine(combinedOutput) || `exit ${exitCode}`;
  return { metrics, summary: detail };
}

function displayCommand(stage) {
  const bin = stage.command === process.execPath ? "node" : stage.command;
  return [bin, ...stage.args].join(" ");
}

async function readGitState(phase, { runCommand, cwd, env, failures }) {
  const headRun = await runCommand({
    stage: `git:head-${phase}`,
    command: "git",
    args: ["rev-parse", "HEAD"],
    cwd,
    env,
  });
  const head = headRun.exitCode === 0 ? headRun.stdout.trim() || null : null;
  if (!head) {
    failures.push(`git rev-parse HEAD (${phase}) failed (exit ${headRun.exitCode})`);
  }

  const statusRun = await runCommand({
    stage: `git:status-${phase}`,
    command: "git",
    args: ["status", "--porcelain"],
    cwd,
    env,
  });
  const status = parsePorcelainStatus(statusRun.stdout);
  const statusOk = statusRun.exitCode === 0;
  if (!statusOk) {
    failures.push(`git status --porcelain (${phase}) failed (exit ${statusRun.exitCode})`);
  }

  return { head, status, statusOk };
}

async function runDiffCheck({ runCommand, cwd, env, failures }) {
  const diffRun = await runCommand({
    stage: "git:diff-check",
    command: "git",
    args: ["diff", "--check"],
    cwd,
    env,
  });
  const diffOutput = `${diffRun.stdout ?? ""}${diffRun.stderr ?? ""}`;
  const diffCheck = {
    ok: diffRun.exitCode === 0,
    exitCode: diffRun.exitCode,
    summary:
      diffRun.exitCode === 0
        ? "clean"
        : firstNonEmptyLine(diffOutput) || `exit ${diffRun.exitCode}`,
  };
  if (!diffCheck.ok) {
    failures.push(`git diff --check failed (exit ${diffCheck.exitCode}): ${diffCheck.summary}`);
  }
  return diffCheck;
}

async function executeStagePlan(plan, { runCommand, cwd, env, now, failures }) {
  const stages = [];
  let buildFailed = false;

  for (const stage of plan) {
    const relCwd = relative(cwd, stage.cwd) || ".";
    if (buildFailed) {
      stages.push({
        name: stage.name,
        status: "skipped",
        exitCode: null,
        durationMs: 0,
        durationSeconds: null,
        command: displayCommand(stage),
        cwd: relCwd,
        files: stage.files,
        summary: "skipped (build failed)",
        metrics: null,
      });
      continue;
    }

    const stageEnv =
      stage.name === "node"
        ? Object.fromEntries(
            Object.entries(env).filter(([k]) => k !== "NODE_TEST_CONTEXT" && k !== "NODE_TEST_WORKER_ID"),
          )
        : env;
    const startedAt = now();
    const result = await runCommand({
      stage: stage.name,
      command: stage.command,
      args: stage.args,
      cwd: stage.cwd,
      env: stageEnv,
    });
    const durationMs = Math.max(0, now() - startedAt);
    const combinedOutput = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    const passed = result.exitCode === 0;
    const { metrics, summary } = summarizeStage(stage.name, result.exitCode, combinedOutput, result.error);
    // workspaces-me2ri: a failing test stage names its failing tests, so the receipt says which test failed.
    const failedTests = !passed && VITEST_STAGES.has(stage.name) ? parseVitestFailedTests(combinedOutput) : [];

    stages.push({
      name: stage.name,
      status: passed ? "passed" : "failed",
      exitCode: result.exitCode,
      durationMs,
      durationSeconds: Number((durationMs / 1000).toFixed(2)),
      command: displayCommand(stage),
      cwd: relCwd,
      files: stage.files,
      summary,
      metrics,
      ...(failedTests.length > 0
        ? { failedTests: { shown: failedTests.slice(0, FAILED_TESTS_CAP), omitted: Math.max(0, failedTests.length - FAILED_TESTS_CAP) } }
        : {}),
      // Keep failure evidence in the JSON receipt; aggregate counts alone hide the failed test or lint rule.
      ...(!passed
        ? { failureOutput: stripAnsi([result.stdout ?? "", result.stderr ?? ""].filter(Boolean).join("\n")) }
        : {}),
    });

    if (!passed) {
      failures.push(`stage ${stage.name} failed (exit ${result.exitCode}): ${summary}`);
      if (stage.name === "build") buildFailed = true;
    }
  }
  return stages;
}

/**
 * Execute the full preflight check plan and return a structured receipt.
 * Dependencies (`cwd`, `env`, `runCommand`, `now`) are injectable for hermetic tests.
 */
export async function runUnitCheck(rawOpts = {}, deps = {}) {
  const opts = normalizeOptions(rawOpts);
  const cwd = deps.cwd ?? REPO_ROOT;
  const env = scrubEnv(deps.env ?? process.env);
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const now = deps.now ?? (() => Date.now());
  const failures = [];
  if (opts.censuses) {
    try {
      const found = (deps.discoverCensuses ?? discoverCensuses)(cwd);
      for (const pkg of CENSUS_PACKAGES) appendUnique(opts[pkg], found[pkg] ?? []);
    }
    catch (error) { failures.push(`census discovery failed: ${error instanceof Error ? error.message : String(error)}`); }
  }
  const ctx = { runCommand, cwd, env, now, failures };

  const before = await readGitState("before", ctx);
  const diffCheck = await runDiffCheck(ctx);
  const stages = await executeStagePlan(buildStagePlan(opts, cwd), ctx);
  const after = await readGitState("after", ctx);

  const headPinned = Boolean(before.head && after.head && before.head === after.head);
  const headDrift = Boolean(before.head && after.head && before.head !== after.head);
  if (headDrift) {
    failures.push(`HEAD drifted during run: ${before.head} -> ${after.head}`);
  }

  const allStagesPassed = stages.every((s) => s.status === "passed");
  const ok =
    headPinned &&
    before.statusOk &&
    after.statusOk &&
    diffCheck.ok &&
    allStagesPassed &&
    failures.length === 0;

  return {
    ok,
    exitCode: ok ? 0 : 1,
    headBefore: before.head,
    headAfter: after.head,
    headPinned,
    headDrift,
    cleanBefore: before.status.clean,
    cleanAfter: after.status.clean,
    statusBefore: before.status.lines,
    statusAfter: after.status.lines,
    diffCheck,
    stages,
    failures,
  };
}

function escapeCell(text) {
  return String(text ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

/** Render a receipt as one concise markdown block. */
export function formatMarkdownReceipt(receipt) {
  const lines = [];
  lines.push(`## Unit Check Receipt — ${receipt.ok ? "PASS" : "FAIL"}`);
  lines.push("");

  if (receipt.headDrift) {
    lines.push(`- **HEAD**: \`${receipt.headBefore}\` -> \`${receipt.headAfter}\` (**DRIFT DETECTED**)`);
  } else {
    lines.push(`- **HEAD**: \`${receipt.headBefore ?? "unresolved"}\``);
  }

  const treeLabel =
    receipt.cleanBefore && receipt.cleanAfter
      ? "clean"
      : `dirty (before: ${receipt.statusBefore.length}, after: ${receipt.statusAfter.length})`;
  lines.push(`- **Working tree**: ${treeLabel}`);
  lines.push(
    `- **git diff --check**: ${receipt.diffCheck.ok ? "PASS" : `FAIL (exit ${receipt.diffCheck.exitCode}: ${receipt.diffCheck.summary})`}`,
  );
  lines.push("");

  if (receipt.stages.length > 0) {
    lines.push("| stage | status | exit | duration_s | summary |");
    lines.push("| --- | --- | ---: | ---: | --- |");
    for (const stage of receipt.stages) {
      const statusLabel =
        stage.status === "passed" ? "PASS" : stage.status === "failed" ? "FAIL" : "SKIP";
      const exitLabel = stage.exitCode === null ? "-" : String(stage.exitCode);
      const durLabel =
        stage.status === "skipped" ? "-" : (stage.durationMs / 1000).toFixed(1);
      lines.push(
        `| ${escapeCell(stage.name)} | ${statusLabel} | ${exitLabel} | ${durLabel} | ${escapeCell(stage.summary)} |`,
      );
    }
    lines.push("");
    for (const stage of receipt.stages) {
      lines.push(`- **${escapeCell(stage.name)}** command: \`${escapeCell(stage.command)}\` (cwd: \`${escapeCell(stage.cwd)}\`)`);
      lines.push(`  - files: ${stage.files.length ? stage.files.map((file) => `\`${escapeCell(file)}\``).join(", ") : "none"}`);
    }
  } else {
    lines.push("_No build, lint, or test stages requested._");
  }

  if (receipt.failures.length > 0) {
    lines.push("");
    lines.push("### Failures");
    for (const failure of receipt.failures) {
      lines.push(`- ${failure}`);
    }
    for (const stage of receipt.stages) {
      if (!stage.failedTests) continue;
      lines.push(`- **${escapeCell(stage.name)}** failing tests:`);
      for (const failed of stage.failedTests.shown) {
        const name = failed.title === null ? `${failed.file} (the file failed to load)` : `${failed.file} > ${failed.title}`;
        lines.push(`  - \`${escapeCell(name)}\``);
      }
      if (stage.failedTests.omitted > 0) {
        lines.push(`  - and ${stage.failedTests.omitted} more failing tests (the JSON receipt's failureOutput has the full output)`);
      }
    }
  }

  return `${lines.join("\n")}\n`;
}

function usageText() {
  return [
    "Usage:",
    "  node scripts/unit-check.mjs [--skip-build] [--skip-lint] [--daemon <file>...] [--cli <file>...] [--tui <file>...] [--node <file>...] [--censuses] [--json]",
    "",
    "Options:",
    "  --skip-build          Skip `npm run build`",
    "  --skip-lint           Skip `npm run lint`",
    "  --daemon <file>...    Run daemon vitest files (repeatable or comma-separated)",
    "  --cli <file>...       Run cli vitest files (repeatable or comma-separated)",
    "  --tui <file>...       Run tui vitest files (repeatable or comma-separated)",
    "  --node <file>...      Run node --test files (repeatable or comma-separated)",
    "  --censuses            Add the census set: *census*, *-wiring and fork-hexagonal-boundary tests of daemon, cli and tui",
    "  --json                Emit structured JSON receipt instead of markdown",
    "  -h, --help            Show this usage text",
  ].join("\n");
}

async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`unit-check: ${err.message}\n\n${usageText()}`);
    return 2;
  }
  if (opts.help) {
    console.log(usageText());
    return 0;
  }
  const receipt = await runUnitCheck(opts);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
  } else {
    process.stdout.write(formatMarkdownReceipt(receipt));
  }
  return receipt.exitCode;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
