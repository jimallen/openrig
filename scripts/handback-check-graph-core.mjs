// handback-check-graph-core.mjs: owner hand-back checks and architect Step-Pack acceptance checks
// as Layer-1 Executable Decision Graphs (workspaces-hq6or). Pure: no I/O.
//
// Two Layer-1 (exec-only) graph shapes:
//   1. Hand-back check graph (`buildHandbackGraph`): run once at the owner's hand-back SHA.
//      verify-head -> build -> typecheck -> lint -> reaching -> censuses -> ddd-diff -> head-after (always) -> green
//      Every node runs `node scripts/run-handback-check.mjs --stage <name> ...` (optionally wrapped
//      with `env HEAVY_RUN_PRIORITY=1 <heavyRun>` for heavy stages). A failing stage halts with exit 2
//      and names `rig graph resume <graph_id> --from <stage>`; reviewers inspect with `rig graph inspect <graph_id>`.
//   2. Step-Pack per-step acceptance graph (`buildStepPackGraph`): shipped alongside each prose step
//      of an architect Step-Pack so the builder verifies build, named red->green tests, scoped lint,
//      and targeted package typechecks in one resumable graph (`rig graph run` / `rig graph resume`).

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
const HEAVY_STEP_STAGES = new Set(["build", "step-tests", "step-lint", "step-typecheck"]);

const SHA_RE = /^[0-9a-f]{40}$/;
// Max 55 chars so `<label>-handback` (9 chars suffix) stays <= EDG's 64-char graph_id ceiling.
const HANDBACK_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,54}$/;
// Max 48 chars so `<label>-step-999z` stays <= EDG's 64-char graph_id ceiling.
const STEP_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;
const STEP_ID_RE = /^step-[0-9]{1,4}[a-z]?$/;

const REACHING_TEST_RE = /^(?:packages\/(?:daemon|cli|ui|tui)\/test\/.+\.test\.tsx?|scripts\/.+\.test\.mjs)$/;

function isSafeRepoRelativePath(rel) {
  if (typeof rel !== "string" || rel.length === 0) return false;
  if (rel.startsWith("/") || rel.includes("\0") || rel.includes("\\")) return false;
  const parts = rel.split("/");
  return parts.every((p) => p !== "" && p !== "." && p !== "..");
}

function isAbsoluteCleanPath(value) {
  return typeof value === "string" && value.startsWith("/") && !value.includes("\0");
}

/** Map touched repo-relative files to the minimal targeted typecheck project list. Pure. */
export function typecheckProjectsForFiles(touchedFiles) {
  const projects = new Set();
  let needsDaemonTests = false;
  for (const rel of touchedFiles) {
    if (rel.startsWith("packages/daemon/src/")) {
      projects.add("packages/daemon/tsconfig.json");
    } else if (rel.startsWith("packages/daemon/test/")) {
      needsDaemonTests = true;
    } else if (rel.startsWith("packages/cli/src/")) {
      projects.add("packages/cli/tsconfig.json");
    } else if (rel.startsWith("packages/cli/test/")) {
      projects.add("packages/cli/tsconfig.test.json");
    } else if (rel.startsWith("packages/cli/scripts/") && (rel.endsWith(".mts") || rel.endsWith(".cts"))) {
      projects.add("packages/cli/scripts/tsconfig.json");
    } else if (rel.startsWith("packages/ui/src/")) {
      projects.add("packages/ui/tsconfig.json");
    } else if (rel.startsWith("packages/ui/test/")) {
      projects.add("packages/ui/tsconfig.test.json");
    } else if (rel.startsWith("packages/ui/twin/")) {
      projects.add("packages/ui/tsconfig.twin.json");
    } else if (rel.startsWith("packages/tui/src/")) {
      projects.add("packages/tui/tsconfig.json");
    } else if (rel.startsWith("packages/tui/test/")) {
      projects.add("packages/tui/tsconfig.test.json");
    } else if (rel.startsWith("scripts/") && (rel.endsWith(".mts") || rel.endsWith(".cts"))) {
      projects.add("scripts/tsconfig.json");
    }
  }
  return {
    projects: [...projects].sort(),
    daemonTests: needsDaemonTests,
  };
}

/** Graph id of a hand-back check run: `<label>-handback`. */
export function handbackGraphIdOf(label) {
  return `${label}-handback`;
}

/** Graph id of a Step-Pack step acceptance run: `<label>-<step>`. */
export function stepPackGraphIdOf(label, step) {
  return `${label}-${step}`;
}

/** Validate options for `buildHandbackGraph`; returns an array of problem descriptions (empty when valid). */
export function handbackOptionProblems(opts) {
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
  for (const key of ["worktree", "logDir", "dddReport"]) {
    if (!isAbsoluteCleanPath(opts[key])) problems.push(`${key} must be an absolute path`);
  }
  if (opts.heavyRun !== undefined && !isAbsoluteCleanPath(opts.heavyRun)) {
    problems.push("heavyRun must be an absolute path when supplied");
  }
  if (opts.dddValidator !== undefined && !isAbsoluteCleanPath(opts.dddValidator)) {
    problems.push("dddValidator must be an absolute path when supplied");
  }
  if (!Array.isArray(opts.reaching) || opts.reaching.length === 0) {
    problems.push("reaching must list at least one repo-relative test file");
  } else {
    for (const rel of opts.reaching) {
      if (!isSafeRepoRelativePath(rel) || !REACHING_TEST_RE.test(rel)) {
        problems.push(`reaching entry must be a safe repo-relative test path: ${String(rel)}`);
      }
    }
  }
  return problems;
}

/** Validate options for `buildStepPackGraph`; returns an array of problem descriptions (empty when valid). */
export function stepPackOptionProblems(opts) {
  const problems = [];
  if (typeof opts.label !== "string" || !STEP_LABEL_RE.test(opts.label)) {
    problems.push("label must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$");
  }
  if (typeof opts.step !== "string" || !STEP_ID_RE.test(opts.step)) {
    problems.push("step must match ^step-[0-9]{1,4}[a-z]?$");
  }
  for (const key of ["worktree", "logDir"]) {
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

function wrapHeavy(heavyRun, stage, heavySet, argv) {
  if (!heavyRun || !heavySet.has(stage)) return argv;
  return ["env", "HEAVY_RUN_PRIORITY=1", heavyRun, ...argv];
}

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
    for (const rel of opts.reaching) baseArgv.push("--reaching", rel);
  } else if (stage === "ddd-diff") {
    baseArgv.push("--expect-head", opts.sha, "--base", opts.base, "--ddd-report", opts.dddReport);
    if (opts.dddValidator) baseArgv.push("--ddd-validator", opts.dddValidator);
  }
  return wrapHeavy(opts.heavyRun, stage, HEAVY_HANDBACK_STAGES, baseArgv);
}

/** Build the Layer-1 EDG spec for one owner hand-back check run. Throws on invalid options. */
export function buildHandbackGraph(opts) {
  const problems = handbackOptionProblems(opts);
  if (problems.length > 0) throw new Error(`handback-check-graph: ${problems.join("; ")}`);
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
  } else if (stage === "step-tests") {
    for (const rel of opts.tests) baseArgv.push("--test", rel);
  } else if (stage === "step-lint" || stage === "step-typecheck") {
    for (const rel of opts.touched) baseArgv.push("--touched", rel);
  }
  return wrapHeavy(opts.heavyRun, stage, HEAVY_STEP_STAGES, baseArgv);
}

/** Build a Layer-1 EDG spec for one step of an architect Step-Pack. Throws on invalid options. */
export function buildStepPackGraph(opts) {
  const problems = stepPackOptionProblems(opts);
  if (problems.length > 0) throw new Error(`step-pack-graph: ${problems.join("; ")}`);
  const exec = (id, argv, dependsOn, extra = {}) => ({
    id,
    kind: "exec",
    argv,
    ...(dependsOn.length > 0 ? { depends_on: dependsOn } : {}),
    ...extra,
  });
  const nodes = [];
  let prev = [];
  if (opts.sha) {
    nodes.push(exec("verify-head", stepStageArgv(opts, "verify-head"), prev));
    prev = ["verify-head"];
  }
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
