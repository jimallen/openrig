// handback-check-graph-core.mjs: owner hand-back checks and architect Step-Pack acceptance checks
// as Layer-1 Executable Decision Graphs (workspaces-hq6or). Pure: no I/O, zero imports.
//
// Two Layer-1 (exec-only) graph shapes:
//   1. Hand-back check graph (`buildHandbackGraph`): run once at the owner's hand-back SHA.
//      verify-head -> build -> typecheck -> lint -> reaching -> censuses -> ddd-diff -> head-after (always) -> green
//      Every node runs `node scripts/run-handback-check.mjs --stage <name> ...` (optionally wrapped
//      with `<heavyRun>` using standard FIFO priority — never the merge-gate priority lane).
//      `reaching` discovers tests reaching `git diff <base>..<sha>` by import or reference (with
//      explicit `reachingNone` + reason for non-test/docs-only diffs; empty selection fails closed).
//   2. Step-Pack per-step acceptance graph (`buildStepPackGraph`): shipped alongside each prose step
//      of an architect Step-Pack:
//      [verify-head?] -> step-red -> [build?] -> step-tests -> step-lint -> step-typecheck -> green
//      `step-red` verifies the named test(s) fail RED against `--base` before the edit so an
//      already-green test is caught before `green`.

/**
 * Options of a hand-back check graph before validation, as a caller or the command line supplies them.
 * @typedef {object} HandbackOptionInput
 * @property {string | undefined} [label]
 * @property {string | undefined} [sha]
 * @property {string | undefined} [base]
 * @property {string | undefined} [worktree]
 * @property {string | undefined} [logDir]
 * @property {string | undefined} [dddReport]
 * @property {string | undefined} [dddValidator]
 * @property {string | undefined} [heavyRun]
 * @property {string[] | undefined} [reaching]
 * @property {boolean | undefined} [reachingNone]
 * @property {string | undefined} [reachingNoneReason]
 * @property {boolean | undefined} [skipPythonLint]
 */

/**
 * How the reaching stage picks its tests: from the diff, or none for a stated reason.
 * @typedef {{ reachingNone: true, reachingNoneReason: string }
 *   | { reachingNone?: false | undefined }} ReachingChoice
 */

/**
 * Valid hand-back options: `handbackOptionProblems` found nothing wrong with them.
 * @typedef {HandbackOptionInput & ReachingChoice & {
 *   label: string, sha: string, base: string, worktree: string, logDir: string, dddReport: string,
 * }} HandbackOptions
 */

/**
 * Options of a Step-Pack step graph before validation.
 * @typedef {object} StepPackOptionInput
 * @property {string | undefined} [label]
 * @property {string | undefined} [step]
 * @property {string | undefined} [base]
 * @property {string | undefined} [sha]
 * @property {string | undefined} [worktree]
 * @property {string | undefined} [logDir]
 * @property {string | undefined} [heavyRun]
 * @property {string[] | undefined} [tests]
 * @property {string[] | undefined} [touched]
 * @property {boolean | undefined} [skipBuild]
 */

/**
 * Valid Step-Pack options: `stepPackOptionProblems` found nothing wrong with them.
 * @typedef {StepPackOptionInput & {
 *   label: string, step: string, base: string, worktree: string, logDir: string,
 *   tests: string[], touched: string[],
 * }} StepPackOptions
 */

/** @typedef {{ op: "always" } | { op: "all_deps_exit_code", eq: number }} GraphGuard */

/**
 * One literal command of a graph.
 * @typedef {object} ExecNode
 * @property {string} id
 * @property {"exec"} kind
 * @property {string[]} argv
 * @property {string[]} [depends_on]
 * @property {GraphGuard} [guard]
 */

/**
 * @callback BuildExecNode
 * @param {string} id
 * @param {string[]} argv
 * @param {string[]} dependsOn
 * @param {{ guard?: GraphGuard }} [extra]
 * @returns {ExecNode}
 */

/**
 * @typedef {object} GraphSpec
 * @property {1} version
 * @property {string} graph_id
 * @property {string} label
 * @property {{ max_wall_ms: number, default_timeout_ms: number, max_output_bytes: number }} limits
 * @property {"fail_closed"} conflict_policy
 * @property {ExecNode[]} nodes
 */

/**
 * Test files that one runner executes from one working directory.
 * @typedef {{ runner: "vitest" | "node", cwdRel: string, files: string[] }} TestRunnerGroup
 */

/**
 * Counts a test runner reported, or why the run does not count as a pass.
 * @typedef {{ ok: true, tests: number, passed: number, failed: number }
 *   | { ok: false, reason: string, tests?: number, passed?: number, failed?: number }} TestCountResult
 */

/**
 * Verdict on the JSON report of a census run.
 * @typedef {{ ok: true, problems: string[], summary: string }
 *   | { ok: false, problems: string[] }} CensusCheck
 */

/** The EDG wall budget and step timeout: the 30-minute EDG ceiling. */
export const HANDBACK_WALL_MS = 1_800_000;

/** Ordered stage ids of a hand-back check graph. */
export const HANDBACK_STAGES = [
  "verify-head",
  "build",
  "typecheck",
  "lint",
  "reaching",
  "censuses",
  "ddd-diff",
  "head-after",
  "green",
];

const HEAVY_HANDBACK_STAGES = new Set(["build", "typecheck", "lint", "reaching", "censuses"]);
const HEAVY_STEP_STAGES = new Set(["step-red", "build", "step-tests", "step-lint", "step-typecheck"]);

const SHA_RE = /^[0-9a-f]{40}$/;
// Max 55 chars so `<label>-handback` (9 chars suffix) stays <= EDG's 64-char graph_id ceiling.
const HANDBACK_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,54}$/;
// Max 48 chars so `<label>-step-999z` stays <= EDG's 64-char graph_id ceiling.
const STEP_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
const STEP_ID_RE = /^step-[0-9]{1,4}[a-z]?$/;

export const REACHING_TEST_RE = /^(?:packages\/(?:daemon|cli|ui|tui)\/test\/.+\.test\.tsx?|scripts\/.+\.test\.mjs)$/;

const WORKSPACE_PACKAGES = ["daemon", "cli", "ui", "tui"];
const GENERIC_FILENAMES = new Set([
  "index.ts", "index.tsx", "index.js", "index.mjs", "index.cjs",
  "types.ts", "utils.ts", "helpers.ts", "constants.ts", "config.ts",
  "errors.ts", "main.ts", "cli.ts", "app.ts", "app.tsx",
]);

/**
 * Text of a group that the pattern captures on every match.
 * @param {RegExpExecArray} match
 * @param {number} group
 * @returns {string}
 */
function capture(match, group) {
  const text = match[group];
  if (text === undefined) throw new Error(`handback-check-graph: group ${group} is not captured by every match`);
  return text;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Value of one key of parsed JSON; undefined when the value is not an object or lacks the key.
 * @param {unknown} value
 * @param {string} key
 * @returns {unknown}
 */
export function jsonField(value, key) {
  return isRecord(value) ? value[key] : undefined;
}

/**
 * @param {unknown} rel
 * @returns {boolean}
 */
export function isSafeRepoRelativePath(rel) {
  if (typeof rel !== "string" || rel.length === 0) return false;
  if (rel.startsWith("/") || rel.startsWith("-") || rel.includes("\0") || rel.includes("\\")) return false;
  const parts = rel.split("/");
  return parts.every((p) => p !== "" && p !== "." && p !== "..");
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isAbsoluteCleanPath(value) {
  return typeof value === "string" && value.startsWith("/") && !value.includes("\0");
}

/**
 * Map touched repo-relative files to the minimal targeted typecheck project list. Pure.
 * @param {readonly string[]} touchedFiles
 * @returns {{ projects: string[], daemonTests: boolean }}
 */
export function typecheckProjectsForFiles(touchedFiles) {
  /** @type {Set<string>} */
  const projects = new Set();
  let needsDaemonTests = false;
  for (const rel of touchedFiles) {
    if (rel.startsWith("packages/daemon/assets/plugins/openrig-core/hooks/scripts/")) {
      projects.add("packages/daemon/assets/plugins/openrig-core/hooks/scripts/tsconfig.json");
    } else if (rel.startsWith("packages/daemon/src/")) {
      projects.add("packages/daemon/tsconfig.json");
    } else if (rel.startsWith("packages/daemon/test/")) {
      needsDaemonTests = true;
    } else if (rel.startsWith("packages/cli/src/")) {
      projects.add("packages/cli/tsconfig.json");
    } else if (rel.startsWith("packages/cli/test/")) {
      projects.add("packages/cli/test/tsconfig.json");
    } else if (rel.startsWith("packages/cli/scripts/") && (rel.endsWith(".mts") || rel.endsWith(".cts"))) {
      projects.add("packages/cli/scripts/tsconfig.json");
    } else if (rel.startsWith("packages/ui/src/")) {
      projects.add("packages/ui/tsconfig.json");
    } else if (rel.startsWith("packages/ui/test/")) {
      projects.add("packages/ui/test/tsconfig.json");
    } else if (rel.startsWith("packages/ui/twin/")) {
      projects.add("packages/ui/tsconfig.twin.json");
    } else if (rel.startsWith("packages/tui/src/")) {
      projects.add("packages/tui/tsconfig.json");
    } else if (rel.startsWith("packages/tui/test/")) {
      projects.add("packages/tui/test/tsconfig.json");
    } else if (rel.startsWith("scripts/") && (rel.endsWith(".mts") || rel.endsWith(".cts"))) {
      projects.add("scripts/tsconfig.json");
    }
  }
  return {
    projects: [...projects].sort(),
    daemonTests: needsDaemonTests,
  };
}

/**
 * Group repo-relative test files by their package runner and working directory. Pure.
 * @param {readonly string[]} files
 * @returns {{ groups: TestRunnerGroup[], invalid: string[] }}
 */
export function groupTestFilesByRunner(files) {
  /** @type {Map<string, string[]>} */
  const vitestByPkg = new Map();
  /** @type {string[]} */
  const nodeFiles = [];
  /** @type {string[]} */
  const invalid = [];
  for (const rel of files) {
    if (!isSafeRepoRelativePath(rel) || !REACHING_TEST_RE.test(rel)) {
      invalid.push(rel);
      continue;
    }
    if (rel.startsWith("scripts/")) {
      nodeFiles.push(rel);
      continue;
    }
    const match = /^packages\/(daemon|cli|ui|tui)\/(test\/.+)$/.exec(rel);
    if (!match) {
      invalid.push(rel);
      continue;
    }
    const pkg = capture(match, 1);
    const pkgFiles = vitestByPkg.get(pkg) ?? [];
    pkgFiles.push(capture(match, 2));
    vitestByPkg.set(pkg, pkgFiles);
  }
  /** @type {TestRunnerGroup[]} */
  const groups = [];
  for (const pkg of WORKSPACE_PACKAGES) {
    const pkgFiles = vitestByPkg.get(pkg);
    if (pkgFiles && pkgFiles.length > 0) {
      groups.push({ runner: "vitest", cwdRel: `packages/${pkg}`, files: [...new Set(pkgFiles)].sort() });
    }
  }
  if (nodeFiles.length > 0) {
    groups.push({ runner: "node", cwdRel: ".", files: [...new Set(nodeFiles)].sort() });
  }
  return { groups, invalid };
}

const ANSI_CSI_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*[A-Za-z]`, "g");

/**
 * @param {unknown} text
 * @returns {string}
 */
function stripAnsi(text) {
  return String(text ?? "").replace(ANSI_CSI_RE, "");
}

/**
 * Verify test runner output reported >= 1 executed/passed test and 0 failures.
 * Fails closed when counts are missing or 0 tests ran (catches empty test files). Pure.
 *
 * @param {string} runner
 * @param {unknown} rawOutput
 * @param {readonly string[]} [expectedFiles]
 * @returns {TestCountResult}
 */
export function parseTestCountOutput(runner, rawOutput, expectedFiles = []) {
  const text = stripAnsi(rawOutput);
  if (runner === "node") {
    // Supports both TAP (`# tests 8`, `# pass 8`, `# fail 0`) and spec (`ℹ tests 8`).
    const testsMatch = [...text.matchAll(/^(?:#|ℹ)\s+tests\s+(\d+)\s*$/gm)].at(-1);
    const passMatch = [...text.matchAll(/^(?:#|ℹ)\s+pass\s+(\d+)\s*$/gm)].at(-1);
    const failMatch = [...text.matchAll(/^(?:#|ℹ)\s+fail\s+(\d+)\s*$/gm)].at(-1);
    if (!testsMatch || !passMatch || !failMatch) {
      return { ok: false, reason: "node --test output did not report test counts" };
    }
    const tests = Number(capture(testsMatch, 1));
    const passed = Number(capture(passMatch, 1));
    const failed = Number(capture(failMatch, 1));
    // Node's test runner reports an empty file (0 test() calls) as a synthetic top-level subtest
    // named identically to the file argument (`ok N - <file>`). Catch and fail closed.
    for (const rel of expectedFiles) {
      const placeholderRe = new RegExp(`^ok\\s+\\d+\\s+-\\s+${escapeRegExp(rel)}\\s*$`, "m");
      if (placeholderRe.test(text)) {
        return { ok: false, tests: 0, passed: 0, failed, reason: `node --test file ${rel} registered 0 test cases; empty test file fails closed` };
      }
    }
    if (tests < 1 || passed < 1) {
      return { ok: false, tests, passed, failed, reason: `node --test executed ${tests} test(s) (${passed} passed); empty test file fails closed` };
    }
    if (failed > 0) {
      return { ok: false, tests, passed, failed, reason: `node --test reported ${failed} failure(s)` };
    }
    return { ok: true, tests, passed, failed };
  }
  if (runner === "vitest") {
    const testsLine = /^\s*Tests\s+(.+)$/m.exec(text);
    const filesLine = /^\s*Test Files\s+(.+)$/m.exec(text);
    if (!testsLine || !filesLine) {
      return { ok: false, reason: "vitest output did not report Test Files / Tests counts" };
    }
    const testCounts = capture(testsLine, 1);
    const fileCounts = capture(filesLine, 1);
    const passedMatch = /(\d+)\s+passed/.exec(testCounts);
    const failedMatch = /(\d+)\s+failed/.exec(testCounts);
    const filesPassedMatch = /(\d+)\s+passed/.exec(fileCounts);
    const filesFailedMatch = /(\d+)\s+failed/.exec(fileCounts);
    const passed = passedMatch ? Number(passedMatch[1]) : 0;
    const failed = failedMatch ? Number(failedMatch[1]) : 0;
    const filesPassed = filesPassedMatch ? Number(filesPassedMatch[1]) : 0;
    const filesFailed = filesFailedMatch ? Number(filesFailedMatch[1]) : 0;
    if (filesPassed < 1 || passed < 1) {
      return { ok: false, tests: passed + failed, passed, failed, reason: `vitest executed ${passed} passed test(s) in ${filesPassed} file(s); empty selection fails closed` };
    }
    if (failed > 0 || filesFailed > 0) {
      return { ok: false, tests: passed + failed, passed, failed, reason: `vitest reported ${failed} failed test(s) in ${filesFailed} file(s)` };
    }
    return { ok: true, tests: passed, passed, failed: 0 };
  }
  return { ok: false, reason: `unsupported test runner: ${String(runner)}` };
}

/**
 * Strictly validate `unit-check.mjs --censuses --json` stdout.
 * Fails closed on malformed/empty JSON, headPinned !== true, headDrift !== false, HEAD mismatch,
 * empty stages, or missing/zero stage test counts. Pure.
 *
 * @param {unknown} rawStdout
 * @param {string} [expectHead]
 * @returns {CensusCheck}
 */
export function validateCensusOutput(rawStdout, expectHead) {
  if (typeof rawStdout !== "string" || rawStdout.trim().length === 0) {
    return { ok: false, problems: ["censuses JSON output is empty"] };
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(rawStdout);
  } catch (err) {
    return { ok: false, problems: [`censuses JSON parse failed: ${err instanceof Error ? err.message : String(err)}`] };
  }
  if (!isRecord(parsed)) {
    return { ok: false, problems: ["censuses JSON root must be an object"] };
  }
  /** @type {string[]} */
  const problems = [];
  if (parsed["ok"] !== true) problems.push(`censuses ok must be true (got ${JSON.stringify(parsed["ok"])})`);
  if (parsed["exitCode"] !== 0) problems.push(`censuses exitCode must be 0 (got ${JSON.stringify(parsed["exitCode"])})`);
  if (parsed["headPinned"] !== true) problems.push(`censuses headPinned must be true (got ${JSON.stringify(parsed["headPinned"])})`);
  if (parsed["headDrift"] !== false) problems.push(`censuses headDrift must be false (got ${JSON.stringify(parsed["headDrift"])})`);
  if (expectHead) {
    if (parsed["headBefore"] !== expectHead) {
      problems.push(`censuses headBefore (${String(parsed["headBefore"])}) does not match expected ${expectHead}`);
    }
    if (parsed["headAfter"] !== expectHead) {
      problems.push(`censuses headAfter (${String(parsed["headAfter"])}) does not match expected ${expectHead}`);
    }
  }
  /** @type {unknown[]} */
  const stages = Array.isArray(parsed["stages"]) ? parsed["stages"] : [];
  if (stages.length === 0) {
    problems.push("censuses stages must be a non-empty array");
  } else {
    for (const stage of stages) {
      const name = String(jsonField(stage, "name") ?? "unknown");
      const status = jsonField(stage, "status");
      const exitCode = jsonField(stage, "exitCode");
      if (status !== "passed" || exitCode !== 0) {
        problems.push(`census stage ${name} did not pass (status=${String(status)}, exitCode=${String(exitCode)})`);
      }
      const testFiles = jsonField(jsonField(stage, "metrics"), "testFiles");
      const tests = jsonField(jsonField(stage, "metrics"), "tests");
      const tfPassed = jsonField(testFiles, "passed");
      const tfFailed = jsonField(testFiles, "failed");
      const tPassed = jsonField(tests, "passed");
      const tFailed = jsonField(tests, "failed");
      if (typeof tfPassed !== "number" || tfPassed < 1 || tfFailed !== 0) {
        problems.push(`census stage ${name} missing/invalid testFiles count (passed=${String(tfPassed)}, failed=${String(tfFailed)})`);
      }
      if (typeof tPassed !== "number" || tPassed < 1 || tFailed !== 0) {
        problems.push(`census stage ${name} missing/invalid tests count (passed=${String(tPassed)}, failed=${String(tFailed)})`);
      }
    }
  }
  if (problems.length > 0) return { ok: false, problems };
  const lines = stages.map((stage) => `  ${String(jsonField(stage, "name"))}: ${String(jsonField(stage, "summary"))}`);
  return {
    ok: true,
    problems: [],
    summary: `censuses ok (head=${String(parsed["headAfter"]).slice(0, 12)}, headPinned=true):\n${lines.join("\n")}\n`,
  };
}

/**
 * @param {string} pathStr
 * @returns {string | null} null when the path climbs above its root
 */
function normalizePosix(pathStr) {
  const parts = pathStr.split("/");
  /** @type {string[]} */
  const stack = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join("/");
}

/**
 * @param {string} rel
 * @returns {string}
 */
function dirnamePosix(rel) {
  const idx = rel.lastIndexOf("/");
  return idx === -1 ? "" : rel.slice(0, idx);
}

/**
 * @param {string} fromFile
 * @param {string} specifier
 * @returns {string[]}
 */
function resolveImportCandidates(fromFile, specifier) {
  /** @type {string[]} */
  const candidates = [];
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const dir = dirnamePosix(fromFile);
    const joined = normalizePosix(dir ? `${dir}/${specifier}` : specifier);
    if (!joined) return candidates;
    const base = joined.replace(/\.(?:[cm]?js|jsx)$/, "");
    candidates.push(joined);
    if (base !== joined) {
      candidates.push(`${base}.ts`, `${base}.tsx`, `${base}.mts`, `${base}.cts`, `${base}.mjs`, `${base}.cjs`, `${base}.js`);
    } else {
      candidates.push(`${joined}.ts`, `${joined}.tsx`, `${joined}.mts`, `${joined}.mjs`, `${joined}.js`);
    }
    candidates.push(`${base}/index.ts`, `${base}/index.tsx`, `${base}/index.mts`, `${base}/index.mjs`, `${base}/index.js`);
    return candidates;
  }
  const pkgMatch = /^@openrig\/(daemon|cli|ui|tui)(?:\/(.+))?$/.exec(specifier);
  if (pkgMatch) {
    const pkg = capture(pkgMatch, 1);
    const sub = pkgMatch[2];
    if (!sub) {
      candidates.push(`packages/${pkg}/src/index.ts`, `packages/${pkg}/src/index.tsx`);
    } else {
      const cleanSub = sub.replace(/^dist\//, "src/").replace(/\.(?:[cm]?js)$/, "");
      const prefixed = cleanSub.startsWith("src/") ? cleanSub : `src/${cleanSub}`;
      candidates.push(
        `packages/${pkg}/${prefixed}.ts`,
        `packages/${pkg}/${prefixed}.tsx`,
        `packages/${pkg}/${prefixed}/index.ts`,
      );
    }
  }
  return candidates;
}

const IMPORT_SPEC_RE = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|(?:import|require)\(\s*["']([^"']+)["']\s*\)/g;

/**
 * @param {string} content
 * @returns {string[]}
 */
function extractImportSpecifiers(content) {
  /** @type {string[]} */
  const specs = [];
  let match;
  IMPORT_SPEC_RE.lastIndex = 0;
  while ((match = IMPORT_SPEC_RE.exec(content)) !== null) {
    const spec = match[1] ?? match[2];
    if (spec) specs.push(spec);
  }
  return specs;
}

/**
 * @param {string} str
 * @returns {string}
 */
function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * @param {string} rel
 * @returns {RegExp[]}
 */
function referencePatternsForFile(rel) {
  /** @type {RegExp[]} */
  const patterns = [];
  // Exact repo-relative path (e.g. "scripts/run-handback-check.mjs")
  patterns.push(new RegExp(`["'\`/\\s]${escapeRegExp(rel)}["'\`\\s]`, "m"));
  // Package-relative path (e.g. "src/domain/foo.ts" or "src/domain/foo.js")
  const pkgMatch = /^packages\/(?:daemon|cli|ui|tui)\/(.+)$/.exec(rel);
  if (pkgMatch) {
    const sub = capture(pkgMatch, 1);
    const jsSub = sub.replace(/\.tsx?$/, ".js");
    patterns.push(new RegExp(`["'\`/]${escapeRegExp(sub)}["'\`]`, "m"));
    if (jsSub !== sub) patterns.push(new RegExp(`["'\`/]${escapeRegExp(jsSub)}["'\`]`, "m"));
  }
  // Specific non-generic filename token (e.g. "run-handback-check.mjs" or "handback-check-graph.mjs")
  const baseName = rel.slice(rel.lastIndexOf("/") + 1);
  if (baseName.length >= 8 && !GENERIC_FILENAMES.has(baseName)) {
    const stem = baseName.replace(/\.(?:tsx?|mts|cts|mjs|cjs|js)$/, "");
    patterns.push(new RegExp(`["'\`/]${escapeRegExp(baseName)}["'\`]`, "m"));
    if (stem.length >= 8 && (rel.endsWith(".ts") || rel.endsWith(".tsx"))) {
      patterns.push(new RegExp(`["'\`/]${escapeRegExp(stem)}\\.(?:ts|tsx|js)["'\`]`, "m"));
    }
  }
  return patterns;
}

/**
 * Discover all tests in `repoFiles` that reach `changedFiles` directly, by transitive static import,
 * or by file/module reference. Pure (no filesystem I/O).
 *
 * @param {string[]} changedFiles Repo-relative changed paths from `git diff --name-only <base>..<sha>`.
 * @param {Array<{ path: string, content: string }>} repoFiles Tracked source + test files with content.
 * @returns {{ reaching: string[], reasons: Record<string, string> }}
 */
export function discoverReachingTests(changedFiles, repoFiles) {
  const fileSet = new Set(repoFiles.map((f) => f.path));
  // Reverse adjacency: targetFile -> Set<importerFile>
  /** @type {Map<string, Set<string>>} */
  const reverseImports = new Map();
  for (const file of repoFiles) {
    const specs = extractImportSpecifiers(file.content);
    for (const spec of specs) {
      const candidates = resolveImportCandidates(file.path, spec);
      for (const cand of candidates) {
        if (fileSet.has(cand)) {
          const importers = reverseImports.get(cand) ?? new Set();
          importers.add(file.path);
          reverseImports.set(cand, importers);
          break;
        }
      }
    }
  }

  /** @type {Map<string, string>} */
  const reasons = new Map();
  /** @type {Set<string>} */
  const visited = new Set();
  /** @type {{ file: string, origin: string, depth: number }[]} */
  const queue = [];

  for (const rel of changedFiles) {
    if (!isSafeRepoRelativePath(rel)) continue;
    if (REACHING_TEST_RE.test(rel) && fileSet.has(rel)) {
      reasons.set(rel, "direct-diff");
    }
    if (!visited.has(rel)) {
      visited.add(rel);
      queue.push({ file: rel, origin: rel, depth: 0 });
    }
  }

  // Transitive reverse-import BFS: the loop also visits the entries it appends.
  for (const { file, origin, depth } of queue) {
    const importers = reverseImports.get(file);
    if (!importers) continue;
    for (const imp of importers) {
      if (REACHING_TEST_RE.test(imp) && !reasons.has(imp)) {
        reasons.set(imp, `import(${origin}, hops=${depth + 1})`);
      }
      if (!visited.has(imp)) {
        visited.add(imp);
        queue.push({ file: imp, origin, depth: depth + 1 });
      }
    }
  }

  // Reference scan: check test files for path/filename references to changed source/script files
  const nonTestChanged = changedFiles.filter(
    (rel) => isSafeRepoRelativePath(rel) && !REACHING_TEST_RE.test(rel) && /\.(?:[cm]?[jt]sx?|sh|py|json)$/.test(rel),
  );
  if (nonTestChanged.length > 0) {
    const matchers = nonTestChanged.map((rel) => ({ rel, patterns: referencePatternsForFile(rel) }));
    for (const file of repoFiles) {
      if (!REACHING_TEST_RE.test(file.path) || reasons.has(file.path)) continue;
      for (const { rel, patterns } of matchers) {
        if (patterns.some((re) => re.test(file.content))) {
          reasons.set(file.path, `reference(${rel})`);
          break;
        }
      }
    }
  }

  const found = [...reasons].sort(([a], [b]) => (a < b ? -1 : 1));
  return {
    reaching: found.map(([file]) => file),
    reasons: Object.fromEntries(found),
  };
}

/**
 * Graph id of a hand-back check run: `<label>-handback`.
 * @param {string} label
 * @returns {string}
 */
export function handbackGraphIdOf(label) {
  return `${label}-handback`;
}

/**
 * Graph id of a Step-Pack step acceptance run: `<label>-<step>`.
 * @param {string} label
 * @param {string} step
 * @returns {string}
 */
export function stepPackGraphIdOf(label, step) {
  return `${label}-${step}`;
}

/** @type {readonly ("worktree" | "logDir" | "dddReport")[]} */
const HANDBACK_PATH_OPTIONS = ["worktree", "logDir", "dddReport"];

/** @type {readonly ("worktree" | "logDir")[]} */
const STEP_PATH_OPTIONS = ["worktree", "logDir"];

/**
 * Validate options for `buildHandbackGraph`; returns an array of problem descriptions (empty when valid).
 * @param {HandbackOptionInput} opts
 * @returns {string[]}
 */
export function handbackOptionProblems(opts) {
  /** @type {string[]} */
  const problems = [];
  if (typeof opts.label !== "string" || !HANDBACK_LABEL_RE.test(opts.label)) {
    problems.push("label must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,54}$");
  }
  if (typeof opts.sha !== "string" || !SHA_RE.test(opts.sha)) {
    problems.push("sha must be a full 40-hex commit id");
  }
  if (typeof opts.base !== "string" || !SHA_RE.test(opts.base)) {
    problems.push("base must be a full 40-hex commit id");
  }
  for (const key of HANDBACK_PATH_OPTIONS) {
    if (!isAbsoluteCleanPath(opts[key])) problems.push(`${key} must be an absolute path`);
  }
  if (opts.heavyRun !== undefined && !isAbsoluteCleanPath(opts.heavyRun)) {
    problems.push("heavyRun must be an absolute path when supplied");
  }
  if (opts.dddValidator !== undefined && !isAbsoluteCleanPath(opts.dddValidator)) {
    problems.push("dddValidator must be an absolute path when supplied");
  }
  const extraReaching = Array.isArray(opts.reaching) ? opts.reaching : [];
  if (opts.reaching !== undefined && !Array.isArray(opts.reaching)) {
    problems.push("reaching must be an array of repo-relative test paths when supplied");
  }
  if (opts.reachingNone === true) {
    if (typeof opts.reachingNoneReason !== "string" || opts.reachingNoneReason.trim().length === 0) {
      problems.push("reachingNoneReason must be a non-empty string when reachingNone is true");
    }
    if (extraReaching.length > 0) {
      problems.push("reachingNone cannot be combined with explicit reaching test paths");
    }
  } else {
    for (const rel of extraReaching) {
      if (!isSafeRepoRelativePath(rel) || !REACHING_TEST_RE.test(rel)) {
        problems.push(`reaching entry must be a safe repo-relative test path: ${String(rel)}`);
      }
    }
  }
  return problems;
}

/**
 * True when `handbackOptionProblems` finds nothing wrong with the options.
 * @param {HandbackOptionInput} opts
 * @returns {opts is HandbackOptions}
 */
export function areHandbackOptions(opts) {
  return handbackOptionProblems(opts).length === 0;
}

/**
 * Validate options for `buildStepPackGraph`; returns an array of problem descriptions (empty when valid).
 * @param {StepPackOptionInput} opts
 * @returns {string[]}
 */
export function stepPackOptionProblems(opts) {
  /** @type {string[]} */
  const problems = [];
  if (typeof opts.label !== "string" || !STEP_LABEL_RE.test(opts.label)) {
    problems.push("label must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$");
  }
  if (typeof opts.step !== "string" || !STEP_ID_RE.test(opts.step)) {
    problems.push("step must match ^step-[0-9]{1,4}[a-z]?$");
  }
  if (typeof opts.base !== "string" || !SHA_RE.test(opts.base)) {
    problems.push("base must be a full 40-hex commit id for the step-red red-first gate");
  }
  for (const key of STEP_PATH_OPTIONS) {
    if (!isAbsoluteCleanPath(opts[key])) problems.push(`${key} must be an absolute path`);
  }
  if (opts.sha !== undefined && (typeof opts.sha !== "string" || !SHA_RE.test(opts.sha))) {
    problems.push("sha must be a full 40-hex commit id when supplied");
  }
  if (opts.heavyRun !== undefined && !isAbsoluteCleanPath(opts.heavyRun)) {
    problems.push("heavyRun must be an absolute path when supplied");
  }
  if (!Array.isArray(opts.tests) || opts.tests.length === 0) {
    problems.push("tests must list at least one repo-relative test file");
  } else {
    for (const rel of opts.tests) {
      if (!isSafeRepoRelativePath(rel) || !REACHING_TEST_RE.test(rel)) {
        problems.push(`tests entry must be a safe repo-relative test path: ${String(rel)}`);
      }
    }
  }
  if (!Array.isArray(opts.touched) || opts.touched.length === 0) {
    problems.push("touched must list at least one repo-relative file");
  } else {
    for (const rel of opts.touched) {
      if (!isSafeRepoRelativePath(rel)) {
        problems.push(`touched entry must be a safe repo-relative path: ${String(rel)}`);
      }
    }
  }
  return problems;
}

/**
 * True when `stepPackOptionProblems` finds nothing wrong with the options.
 * @param {StepPackOptionInput} opts
 * @returns {opts is StepPackOptions}
 */
export function areStepPackOptions(opts) {
  return stepPackOptionProblems(opts).length === 0;
}

/**
 * Owner checks use standard FIFO heavy-run, never HEAVY_RUN_PRIORITY=1 (reserved for CoS merge gate).
 * @param {string | undefined} heavyRun
 * @param {string} stage
 * @param {ReadonlySet<string>} heavySet
 * @param {string[]} argv
 * @returns {string[]}
 */
function wrapHeavy(heavyRun, stage, heavySet, argv) {
  if (!heavyRun || !heavySet.has(stage)) return argv;
  return [heavyRun, ...argv];
}

/**
 * @param {HandbackOptions} opts
 * @param {string} stage
 * @returns {string[]}
 */
function handbackStageArgv(opts, stage) {
  const baseArgv = [
    "node",
    "scripts/run-handback-check.mjs",
    "--stage", stage,
    "--worktree", opts.worktree,
    "--log-dir", opts.logDir,
  ];
  if (stage === "verify-head" || stage === "head-after") {
    baseArgv.push("--expect-head", opts.sha);
  } else if (stage === "lint" && opts.skipPythonLint === true) {
    baseArgv.push("--skip-python-lint");
  } else if (stage === "reaching") {
    baseArgv.push("--base", opts.base, "--expect-head", opts.sha);
    if (opts.reachingNone === true) {
      baseArgv.push("--reaching-none", "--reaching-none-reason", opts.reachingNoneReason);
    } else if (Array.isArray(opts.reaching)) {
      for (const rel of opts.reaching) baseArgv.push("--reaching", rel);
    }
  } else if (stage === "censuses") {
    baseArgv.push("--expect-head", opts.sha);
  } else if (stage === "ddd-diff") {
    baseArgv.push("--expect-head", opts.sha, "--base", opts.base, "--ddd-report", opts.dddReport);
    if (opts.dddValidator) baseArgv.push("--ddd-validator", opts.dddValidator);
  }
  return wrapHeavy(opts.heavyRun, stage, HEAVY_HANDBACK_STAGES, baseArgv);
}

/**
 * Build the Layer-1 EDG spec for one owner hand-back check run. Throws on invalid options.
 * @param {HandbackOptionInput} opts
 * @returns {GraphSpec}
 */
export function buildHandbackGraph(opts) {
  if (!areHandbackOptions(opts)) {
    throw new Error(`handback-check-graph: ${handbackOptionProblems(opts).join("; ")}`);
  }
  /** @type {BuildExecNode} */
  const exec = (id, argv, dependsOn, extra = {}) => ({
    id,
    kind: "exec",
    argv,
    ...(dependsOn.length > 0 ? { depends_on: dependsOn } : {}),
    ...extra,
  });
  const nodes = [
    exec("verify-head", handbackStageArgv(opts, "verify-head"), []),
    exec("build", handbackStageArgv(opts, "build"), ["verify-head"]),
    exec("typecheck", handbackStageArgv(opts, "typecheck"), ["build"]),
    exec("lint", handbackStageArgv(opts, "lint"), ["typecheck"]),
    exec("reaching", handbackStageArgv(opts, "reaching"), ["lint"]),
    exec("censuses", handbackStageArgv(opts, "censuses"), ["reaching"]),
    exec("ddd-diff", handbackStageArgv(opts, "ddd-diff"), ["censuses"]),
    exec("head-after", handbackStageArgv(opts, "head-after"), ["ddd-diff"], { guard: { op: "always" } }),
    exec("green", ["true"], ["ddd-diff", "head-after"], { guard: { op: "all_deps_exit_code", eq: 0 } }),
  ];
  return {
    version: 1,
    graph_id: handbackGraphIdOf(opts.label),
    label: `handback check ${opts.label} at ${opts.sha.slice(0, 12)}`,
    limits: {
      max_wall_ms: HANDBACK_WALL_MS,
      default_timeout_ms: HANDBACK_WALL_MS,
      max_output_bytes: 16_384,
    },
    conflict_policy: "fail_closed",
    nodes,
  };
}

/**
 * @param {StepPackOptions} opts
 * @param {string} stage
 * @returns {string[]}
 */
function stepStageArgv(opts, stage) {
  const baseArgv = [
    "node",
    "scripts/run-handback-check.mjs",
    "--stage", stage,
    "--worktree", opts.worktree,
    "--log-dir", opts.logDir,
  ];
  if (stage === "verify-head" && opts.sha) {
    baseArgv.push("--expect-head", opts.sha);
  } else if (stage === "step-red") {
    baseArgv.push("--base", opts.base);
    if (opts.skipBuild === true) baseArgv.push("--skip-build");
    for (const rel of opts.tests) baseArgv.push("--test", rel);
    for (const rel of opts.touched) baseArgv.push("--touched", rel);
  } else if (stage === "step-tests") {
    for (const rel of opts.tests) baseArgv.push("--test", rel);
  } else if (stage === "step-lint" || stage === "step-typecheck") {
    for (const rel of opts.touched) baseArgv.push("--touched", rel);
  }
  return wrapHeavy(opts.heavyRun, stage, HEAVY_STEP_STAGES, baseArgv);
}

/**
 * Build a Layer-1 EDG spec for one step of an architect Step-Pack. Throws on invalid options.
 * @param {StepPackOptionInput} opts
 * @returns {GraphSpec}
 */
export function buildStepPackGraph(opts) {
  if (!areStepPackOptions(opts)) {
    throw new Error(`step-pack-graph: ${stepPackOptionProblems(opts).join("; ")}`);
  }
  /** @type {BuildExecNode} */
  const exec = (id, argv, dependsOn, extra = {}) => ({
    id,
    kind: "exec",
    argv,
    ...(dependsOn.length > 0 ? { depends_on: dependsOn } : {}),
    ...extra,
  });
  /** @type {ExecNode[]} */
  const nodes = [];
  /** @type {string[]} */
  let prev = [];
  if (opts.sha) {
    nodes.push(exec("verify-head", stepStageArgv(opts, "verify-head"), prev));
    prev = ["verify-head"];
  }
  nodes.push(exec("step-red", stepStageArgv(opts, "step-red"), prev));
  prev = ["step-red"];
  if (opts.skipBuild !== true) {
    nodes.push(exec("build", stepStageArgv(opts, "build"), prev));
    prev = ["build"];
  }
  nodes.push(exec("step-tests", stepStageArgv(opts, "step-tests"), prev));
  nodes.push(exec("step-lint", stepStageArgv(opts, "step-lint"), ["step-tests"]));
  nodes.push(exec("step-typecheck", stepStageArgv(opts, "step-typecheck"), ["step-lint"]));
  nodes.push(exec("green", ["true"], ["step-typecheck"], { guard: { op: "all_deps_exit_code", eq: 0 } }));
  return {
    version: 1,
    graph_id: stepPackGraphIdOf(opts.label, opts.step),
    label: `step-pack ${opts.label} ${opts.step}`,
    limits: {
      max_wall_ms: HANDBACK_WALL_MS,
      default_timeout_ms: HANDBACK_WALL_MS,
      max_output_bytes: 16_384,
    },
    conflict_policy: "fail_closed",
    nodes,
  };
}
