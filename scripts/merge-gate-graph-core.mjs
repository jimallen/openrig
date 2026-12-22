// merge-gate-graph-core.mjs: the merge gate as chained Executable Decision Graphs (workspaces-r5ix2). Pure: no I/O.
//
// One gate is four graphs run one after another, because EDG caps a run at 30 minutes of wall time
// (EDG_LIMITS.maxWallMs ceiling, kept by Jim's decision 2026-12-16) and a whole gate takes about that long at low load.
// Split by measured stage times (G135 at 5499bd91f, load 3-25: build 23s, python-setup 1s, lint 1m29s,
// test-repo 2m30s, suite-daemon 18m32s, cli+tui in parallel 5m53s). The daemon suite alone overran 30 minutes at
// load ~30 (r5ix2 trial: 2295 of 2522 files in 1800 s; G138 took 33m28s), so it runs as two vitest shards, each in
// its own graph with the full worker budget:
//   setup    : verify-head, build, python-setup, lint, test-repo, head-after, green
//   daemon-1 : verify-head, suite-daemon-1 (vitest --shard=1/2), head-after, green
//   daemon-2 : verify-head, suite-daemon-2 (vitest --shard=2/2), census, head-after, green
//   clitui   : verify-head, suite-cli | suite-tui (parallel at --workers 2 or more; at 1, tui after cli, as today),
//              head-after, green
// census reads both shard logs, so it fails unless every census file on disk ran in one of them, and it also fails
// unless each shard's <stage>.exit says 0 and was written after that shard's log (run-merge-gate.sh clears a stage's
// .exit before it runs). So a halted or timed-out daemon-1 leaves census red in daemon-2: after fixing it, resume
// daemon-1 from its shard, then daemon-2 from census.
// Every stage node runs `scripts/run-merge-gate.sh --stage <name>` through heavy-run with the merge-gate priority lane,
// so commands, env scrubbing and the census set check keep one source of truth. Setup stages chain on exit 0
// (fail-fast). Test stages need only the part's verify-head, so one failing suite never stops a sibling: the full
// gate's rule that test stages always run to completion. head-after always runs; `green` needs every stage and
// head-after at exit 0, so a part with any red stage halts there and `rig graph run` exits 2, its packet naming the
// first red stage in `rig graph resume <id> --from <stage>`.

/**
 * The options of one gate. Every value may come straight from the command line: gateOptionProblems checks them.
 * @typedef {{
 *   sha: string,
 *   label: string,
 *   worktree: string,
 *   logDir: string,
 *   heavyRun: string,
 *   workers: number,
 *   full?: boolean,
 *   base?: string,
 *   nightlyDir?: string,
 * }} GateOptions
 * @typedef {GateOptions & { part: string }} GatePartOptions
 * @typedef {{ op: "always" } | { op: "all_deps_exit_code", eq: number } | { op: "exit_code", node: string, eq: number }} GateGuard
 * @typedef {{ guard?: GateGuard, parallel_safe?: boolean }} GateNodeExtra
 * @typedef {{ id: string, kind: "exec", argv: string[], depends_on?: string[] } & GateNodeExtra} GateNode
 * @typedef {{
 *   version: 1,
 *   graph_id: string,
 *   label: string,
 *   limits: { max_wall_ms: number, default_timeout_ms: number, max_output_bytes: number },
 *   conflict_policy: "fail_closed",
 *   nodes: GateNode[],
 * }} GateGraph
 */

export const PARTS = ["setup", "daemon-1", "daemon-2", "clitui"];

/** The EDG wall budget and step timeout every part uses: the 30-minute ceiling. */
export const PART_WALL_MS = 1_800_000;

const SHA_RE = /^[0-9a-f]{40}$/;
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,54}$/;

/** The stages whose exit codes decide whether the chain goes on after `setup` (fail-fast, as the full gate). */
export const SETUP_FAIL_FAST_STAGES = ["select", "build", "python-setup", "lint"];

/** @param {GateOptions} opts */
function modeFlags(opts) {
  const flags = [opts.full === true ? "--full" : "--reach-only"];
  if (typeof opts.base === "string" && opts.base.length > 0) flags.push("--base", opts.base);
  if (typeof opts.nightlyDir === "string" && opts.nightlyDir.length > 0) flags.push("--nightly-dir", opts.nightlyDir);
  return flags;
}

/**
 * @param {GateOptions} opts
 * @param {string} stage
 */
function stageArgv(opts, stage) {
  const suiteStage = stage === "suite-daemon-1" || stage === "suite-daemon-2" || stage === "suite-cli" || stage === "suite-tui";
  return [
    "env", "HEAVY_RUN_PRIORITY=1", opts.heavyRun,
    "bash", "scripts/run-merge-gate.sh", "--stage", stage,
    "--worktree", opts.worktree, "--log-dir", opts.logDir, "--workers", String(opts.workers),
    ...(suiteStage ? modeFlags(opts) : []),
  ];
}

/** @param {GateOptions} opts */
function selectArgv(opts) {
  return [
    "bash", "scripts/run-merge-gate.sh", "--stage", "select",
    "--worktree", opts.worktree, "--log-dir", opts.logDir, "--workers", String(opts.workers),
    ...modeFlags(opts),
  ];
}

/** @param {GateOptions} opts */
function verifyHeadArgv(opts) {
  return [
    "bash", "scripts/run-merge-gate.sh", "--stage", "verify-head", "--expect-head", opts.sha,
    "--worktree", opts.worktree, "--log-dir", opts.logDir,
  ];
}

/**
 * Check the options a gate graph is built from; returns a list of problems (empty when valid).
 * @param {GatePartOptions} opts
 * @returns {string[]}
 */
export function gateOptionProblems(opts) {
  /** @type {string[]} */
  const problems = [];
  if (!PARTS.includes(opts.part)) problems.push(`part must be one of ${PARTS.join(", ")}`);
  if (typeof opts.sha !== "string" || !SHA_RE.test(opts.sha)) problems.push("sha must be a full 40-hex commit id");
  if (typeof opts.label !== "string" || !LABEL_RE.test(opts.label)) problems.push("label must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,54}$");
  /** @type {("worktree" | "logDir" | "heavyRun")[]} */
  const pathOptions = ["worktree", "logDir", "heavyRun"];
  for (const key of pathOptions) {
    if (typeof opts[key] !== "string" || !opts[key].startsWith("/")) problems.push(`${key} must be an absolute path`);
  }
  if (opts.nightlyDir !== undefined && (typeof opts.nightlyDir !== "string" || !opts.nightlyDir.startsWith("/"))) {
    problems.push("nightlyDir must be an absolute path");
  }
  if (opts.base !== undefined && (typeof opts.base !== "string" || opts.base.trim().length === 0)) {
    problems.push("base must be a non-empty git ref");
  }
  if (opts.full !== undefined && typeof opts.full !== "boolean") {
    problems.push("full must be a boolean");
  }
  if (!Number.isInteger(opts.workers) || opts.workers < 1 || opts.workers > 6) problems.push("workers must be an integer in 1..6");
  return problems;
}

/**
 * The graph id of one part of one gate: `<label>-<part>`.
 * @param {string} label
 * @param {string} part
 */
export function graphIdOf(label, part) {
  return `${label}-${part}`;
}

/**
 * Build the EDG spec (a plain object, serialised as JSON) for one part of the gate. Throws on invalid options.
 * @param {GatePartOptions} opts
 * @returns {GateGraph}
 */
export function buildGateGraph(opts) {
  const problems = gateOptionProblems(opts);
  if (problems.length > 0) throw new Error(`merge-gate-graph: ${problems.join("; ")}`);
  /**
   * @param {string} id
   * @param {string[]} argv
   * @param {string[]} dependsOn
   * @param {GateNodeExtra} [extra]
   * @returns {GateNode}
   */
  const exec = (id, argv, dependsOn, extra = {}) => ({
    id, kind: "exec", argv, ...(dependsOn.length > 0 ? { depends_on: dependsOn } : {}), ...extra,
  });
  const nodes = [exec("verify-head", verifyHeadArgv(opts), [])];
  /** @type {string[]} */
  let stages;
  if (opts.part === "setup") {
    nodes.push(exec("select", selectArgv(opts), ["verify-head"]));
    nodes.push(exec("build", stageArgv(opts, "build"), ["select"]));
    nodes.push(exec("python-setup", stageArgv(opts, "python-setup"), ["build"]));
    nodes.push(exec("lint", stageArgv(opts, "lint"), ["python-setup"]));
    nodes.push(exec("test-repo", stageArgv(opts, "test-repo"), ["lint"]));
    stages = ["test-repo"];
  } else if (opts.part === "daemon-1") {
    nodes.push(exec("suite-daemon-1", stageArgv(opts, "suite-daemon-1"), ["verify-head"]));
    stages = ["suite-daemon-1"];
  } else if (opts.part === "daemon-2") {
    nodes.push(exec("suite-daemon-2", stageArgv(opts, "suite-daemon-2"), ["verify-head"]));
    // The census set check reads both shard logs; it runs whatever the shard's exit, as in the full gate.
    nodes.push(exec("census", stageArgv(opts, "census"), ["suite-daemon-2"], {
      guard: { op: "exit_code", node: "verify-head", eq: 0 },
    }));
    stages = ["suite-daemon-2", "census"];
  } else {
    if (opts.workers >= 2) {
      // Each suite gets its share of the budget (run-merge-gate.sh CLI_WORKERS + TUI_WORKERS = WORKERS).
      nodes.push(exec("suite-cli", stageArgv(opts, "suite-cli"), ["verify-head"], { parallel_safe: true }));
      nodes.push(exec("suite-tui", stageArgv(opts, "suite-tui"), ["verify-head"], { parallel_safe: true }));
    } else {
      // One worker: the full gate runs them one after the other, so tui waits for cli and runs whatever cli's exit.
      nodes.push(exec("suite-cli", stageArgv(opts, "suite-cli"), ["verify-head"]));
      nodes.push(exec("suite-tui", stageArgv(opts, "suite-tui"), ["suite-cli"], {
        guard: { op: "exit_code", node: "verify-head", eq: 0 },
      }));
    }
    stages = ["suite-cli", "suite-tui"];
  }
  nodes.push(exec("head-after", verifyHeadArgv(opts), stages, { guard: { op: "always" } }));
  nodes.push(exec("green", ["true"], [...stages, "head-after"], { guard: { op: "all_deps_exit_code", eq: 0 } }));
  const modeLabel = opts.full === true ? "full" : "reach-only";
  return {
    version: 1,
    graph_id: graphIdOf(opts.label, opts.part),
    label: `merge gate ${opts.label} ${opts.part} (${modeLabel}) at ${opts.sha.slice(0, 12)}`,
    limits: { max_wall_ms: PART_WALL_MS, default_timeout_ms: PART_WALL_MS, max_output_bytes: 16_384 },
    conflict_policy: "fail_closed",
    nodes,
  };
}

/**
 * Whether the chain goes on after a part. `setup` goes on only when every fail-fast stage exited 0 (a red test-repo
 * still lets the suites run, as in the full gate); every later part always goes on.
 * @param {string} part
 * @param {Record<string, number | null>} stageExits exit code per stage from <log-dir>/<stage>.exit, null if absent
 */
export function chainContinues(part, stageExits) {
  if (part !== "setup") return true;
  return SETUP_FAIL_FAST_STAGES.every((stage) => stageExits[stage] === 0);
}
