// workspaces-r5ix2: the merge gate as chained Executable Decision Graphs.
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { PARTS, PART_WALL_MS, buildGateGraph, chainContinues, gateOptionProblems } from "./merge-gate-graph-core.mjs";

scrubInheritedGitEnv();

const REPO_ROOT = resolve(import.meta.dirname, "..");
const RUNNER = join(REPO_ROOT, "scripts", "merge-gate-graph.mjs");
const SHA = "5499bd91f1c94f1b4392d698f38528238855a194";
const BASE = { sha: SHA, label: "g999", worktree: "/w/cos-release7", logDir: "/w/gates/g999-tip", heavyRun: "/w/heavy-run", workers: 6 };

/**
 * Look up nodes by id. A missing node fails, so a check for an absent field cannot pass on an absent node.
 * @param {import("./merge-gate-graph-core.mjs").GateGraph} spec
 * @returns {(id: string) => import("./merge-gate-graph-core.mjs").GateNode}
 */
const byId = (spec) => (id) => {
  const node = spec.nodes.find((n) => n.id === id);
  assert.ok(node, `${spec.graph_id} has no node ${id}`);
  return node;
};

test("r5ix2 + w0jx7: each part is the gate's stages in order (reach-only default with select stage), heavy stages through heavy-run", () => {
  /** @type {Record<string, string[]>} */
  const expected = {
    setup: ["verify-head", "select", "build", "python-setup", "lint", "test-repo", "head-after", "green"],
    "daemon-1": ["verify-head", "suite-daemon-1", "head-after", "green"],
    "daemon-2": ["verify-head", "suite-daemon-2", "census", "head-after", "green"],
    clitui: ["verify-head", "suite-cli", "suite-tui", "head-after", "green"],
  };
  assert.deepEqual(PARTS, ["setup", "daemon-1", "daemon-2", "clitui"]);
  for (const part of PARTS) {
    const spec = buildGateGraph({ ...BASE, part });
    assert.deepEqual(spec.nodes.map((n) => n.id), expected[part]);
    assert.equal(spec.graph_id, `g999-${part}`);
    assert.equal(spec.conflict_policy, "fail_closed");
    assert.deepEqual(spec.limits, { max_wall_ms: PART_WALL_MS, default_timeout_ms: PART_WALL_MS, max_output_bytes: 16_384 });
    for (const node of spec.nodes) {
      if (node.id === "green") { assert.deepEqual(node.argv, ["true"]); continue; }
      if (node.id === "verify-head" || node.id === "head-after") {
        assert.deepEqual(node.argv, ["bash", "scripts/run-merge-gate.sh", "--stage", "verify-head", "--expect-head", SHA,
          "--worktree", BASE.worktree, "--log-dir", BASE.logDir]);
        continue;
      }
      if (node.id === "select") {
        assert.deepEqual(node.argv, ["bash", "scripts/run-merge-gate.sh", "--stage", "select",
          "--worktree", BASE.worktree, "--log-dir", BASE.logDir, "--workers", "6", "--reach-only"]);
        continue;
      }
      const suiteStage = node.id === "suite-daemon-1" || node.id === "suite-daemon-2" || node.id === "suite-cli" || node.id === "suite-tui";
      assert.deepEqual(node.argv, ["env", "HEAVY_RUN_PRIORITY=1", BASE.heavyRun, "bash", "scripts/run-merge-gate.sh", "--stage", node.id,
        "--worktree", BASE.worktree, "--log-dir", BASE.logDir, "--workers", "6", ...(suiteStage ? ["--reach-only"] : [])]);
    }
  }
});

test("r5ix2 + w0jx7: setup stages chain fail-fast (select -> build -> python-setup -> lint -> test-repo); test stages need only verify-head; only cli and tui run in parallel", () => {
  const setup = byId(buildGateGraph({ ...BASE, part: "setup" }));
  assert.deepEqual(setup("select").depends_on, ["verify-head"]);
  assert.deepEqual(setup("build").depends_on, ["select"]);
  assert.deepEqual(setup("python-setup").depends_on, ["build"]);
  assert.deepEqual(setup("lint").depends_on, ["python-setup"]);
  assert.deepEqual(setup("test-repo").depends_on, ["lint"]);
  for (const id of ["select", "build", "python-setup", "lint", "test-repo"]) assert.equal(setup(id).guard, undefined, id); // default: all deps exit 0
  const daemon1 = byId(buildGateGraph({ ...BASE, part: "daemon-1" }));
  assert.deepEqual(daemon1("suite-daemon-1").depends_on, ["verify-head"]);
  assert.equal(daemon1("suite-daemon-1").guard, undefined);
  assert.deepEqual(daemon1("green").depends_on, ["suite-daemon-1", "head-after"]); // shard 1's graph is green only at shard 1 exit 0
  const daemon2 = byId(buildGateGraph({ ...BASE, part: "daemon-2" }));
  assert.deepEqual(daemon2("suite-daemon-2").depends_on, ["verify-head"]);
  assert.equal(daemon2("suite-daemon-2").guard, undefined);
  assert.deepEqual(daemon2("census").depends_on, ["suite-daemon-2"]);
  assert.deepEqual(daemon2("census").guard, { op: "exit_code", node: "verify-head", eq: 0 }); // runs whatever the shard's exit
  assert.deepEqual(daemon2("green").depends_on, ["suite-daemon-2", "census", "head-after"]);
  const clitui = byId(buildGateGraph({ ...BASE, part: "clitui" }));
  for (const id of ["suite-cli", "suite-tui"]) {
    assert.deepEqual(clitui(id).depends_on, ["verify-head"]);
    assert.equal(clitui(id).parallel_safe, true);
  }
  for (const part of PARTS) {
    const spec = buildGateGraph({ ...BASE, part });
    const nodes = byId(spec);
    assert.deepEqual(spec.nodes.filter((n) => n.parallel_safe).map((n) => n.id), part === "clitui" ? ["suite-cli", "suite-tui"] : []);
    assert.deepEqual(nodes("head-after").guard, { op: "always" });
    const stages = nodes("head-after").depends_on ?? [];
    assert.deepEqual(nodes("green").depends_on, [...stages, "head-after"]);
    assert.deepEqual(nodes("green").guard, { op: "all_deps_exit_code", eq: 0 });
  }
});

test("r5ix2 review F2: at --workers 1 the clitui part runs tui after cli, as the full gate does; from 2 they run side by side", () => {
  const one = byId(buildGateGraph({ ...BASE, workers: 1, part: "clitui" }));
  assert.deepEqual(one("suite-cli").depends_on, ["verify-head"]);
  assert.deepEqual(one("suite-tui").depends_on, ["suite-cli"]);
  assert.deepEqual(one("suite-tui").guard, { op: "exit_code", node: "verify-head", eq: 0 }); // runs whatever cli's exit
  for (const id of ["suite-cli", "suite-tui"]) assert.equal(one(id).parallel_safe, undefined, id);
  assert.deepEqual(one("head-after").depends_on, ["suite-cli", "suite-tui"]);
  assert.deepEqual(one("green").depends_on, ["suite-cli", "suite-tui", "head-after"]);
  const two = byId(buildGateGraph({ ...BASE, workers: 2, part: "clitui" }));
  for (const id of ["suite-cli", "suite-tui"]) {
    assert.deepEqual(two(id).depends_on, ["verify-head"]);
    assert.equal(two(id).parallel_safe, true);
  }
});

test("r5ix2: the chain stops after setup only when a fail-fast stage is not green", () => {
  const green = { select: 0, build: 0, "python-setup": 0, lint: 0 };
  assert.equal(chainContinues("setup", green), true); // a red test-repo still lets the suites run
  assert.equal(chainContinues("setup", { ...green, select: 2 }), false);
  assert.equal(chainContinues("setup", { ...green, build: 1 }), false);
  assert.equal(chainContinues("setup", { ...green, "python-setup": 7 }), false);
  assert.equal(chainContinues("setup", { ...green, lint: 2 }), false);
  assert.equal(chainContinues("setup", { ...green, lint: null }), false); // never ran (verify-head refused, or halted)
  assert.equal(chainContinues("daemon-1", {}), true);
  assert.equal(chainContinues("daemon-2", {}), true);
  assert.equal(chainContinues("clitui", {}), true);
});

test("r5ix2: gate options are refused unless sha, label, paths and workers are exact", () => {
  assert.deepEqual(gateOptionProblems({ ...BASE, part: "setup" }), []);
  /** @type {[change: Partial<import("./merge-gate-graph-core.mjs").GatePartOptions>, message: RegExp][]} */
  const bad = [
    [{ part: "suites" }, /part must be one of/],
    [{ sha: SHA.slice(0, 12) }, /sha must be a full 40-hex/],
    [{ label: "-g1" }, /label must match/],
    [{ label: "g 1" }, /label must match/],
    [{ label: `g${"1".repeat(55)}` }, /label must match/], // 56 characters: "<label>-daemon-1" would pass EDG's 64
    [{ worktree: "cos-release7" }, /worktree must be an absolute path/],
    [{ logDir: "gates/g1" }, /logDir must be an absolute path/],
    [{ heavyRun: "heavy-run" }, /heavyRun must be an absolute path/],
    [{ workers: 0 }, /workers must be an integer in 1..6/],
    [{ workers: 7 }, /workers must be an integer in 1..6/],
  ];
  for (const [change, message] of bad) {
    const problems = gateOptionProblems({ ...BASE, part: "setup", ...change });
    assert.equal(problems.length, 1, JSON.stringify(change));
    assert.match(problems[0] ?? "", message);
    assert.throws(() => buildGateGraph({ ...BASE, part: "setup", ...change }), message);
  }
});

test("r5ix2: every part passes the real EDG validator (packages/daemon dist) within its limits", async () => {
  const validator = join(REPO_ROOT, "packages", "daemon", "dist", "domain", "edg", "edg-validator.js");
  assert.ok(existsSync(validator), "build packages/daemon first (test:repo does)");
  const { validateGraph } = await import(validator);
  for (const part of PARTS) {
    const result = validateGraph(buildGateGraph({ ...BASE, part }));
    assert.equal(result.ok, true, `${part}: ${JSON.stringify(result.refusals ?? result)}`);
  }
  for (const part of PARTS) {
    const result = validateGraph(buildGateGraph({ ...BASE, workers: 1, part }));
    assert.equal(result.ok, true, `${part} at --workers 1: ${JSON.stringify(result.refusals ?? result)}`);
  }
  const longest = buildGateGraph({ ...BASE, label: `g${"1".repeat(54)}`, part: "daemon-1" }); // the longest label and part name
  assert.equal(longest.graph_id.length, 64);
  assert.equal(validateGraph(longest).ok, true);
  const over = { ...buildGateGraph({ ...BASE, part: "daemon-1" }), limits: { max_wall_ms: PART_WALL_MS + 1 } };
  assert.equal(validateGraph(over).ok, false); // the 30-minute ceiling is EDG's, and each part sits exactly on it
});

// A fake `rig` that records each call and plays a scripted outcome per part: it writes the <stage>.exit files the
// real stages would, then exits as `rig graph run` would (0 complete, 2 halted).
/** @typedef {{ rc: number, from?: string, exits: Record<string, number> }} PartOutcome */

/**
 * @param {string} root
 * @param {Record<string, PartOutcome>} outcomes
 */
function fakeRig(root, outcomes) {
  const script = join(root, "fake-rig.cjs");
  writeFileSync(script, `
const fs = require("node:fs"); const path = require("node:path");
const spec = JSON.parse(fs.readFileSync(process.argv[5], "utf8"));
const part = spec.label.split(" ")[3];
fs.appendFileSync(${JSON.stringify(join(root, "calls.txt"))}, [process.cwd(), ...process.argv.slice(2)].join(" ") + "\\n");
const outcome = ${JSON.stringify(outcomes)}[part];
const logDir = spec.nodes[0].argv[spec.nodes[0].argv.indexOf("--log-dir") + 1];
for (const [stage, code] of Object.entries(outcome.exits)) fs.writeFileSync(path.join(logDir, stage + ".exit"), code + "\\n");
console.log("packet " + spec.graph_id + (outcome.rc ? " halted\\nresume: rig graph resume " + spec.graph_id + " --from " + outcome.from : " complete"));
process.exit(outcome.rc);
`.trimStart());
  const bin = join(root, "rig");
  writeFileSync(bin, `#!/bin/sh\nexec node "${script}" "$@"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

/**
 * @param {string} root
 * @param {Record<string, PartOutcome>} outcomes
 * @param {string} [logDir]
 */
function runChain(root, outcomes, logDir = join(root, "gate")) {
  const worktree = join(root, "wt");
  mkdirSync(worktree, { recursive: true });
  const r = spawnSync(process.execPath, [RUNNER, "run", "--sha", SHA, "--label", "g999", "--worktree", worktree, "--log-dir", logDir,
    "--heavy-run", "/w/heavy-run", "--workers", "6"], {
    encoding: "utf8", env: { PATH: `${dirname(fakeRig(root, outcomes))}:${process.env["PATH"] ?? ""}` },
  });
  const calls = existsSync(join(root, "calls.txt")) ? readFileSync(join(root, "calls.txt"), "utf8").trim().split("\n") : [];
  return { r, calls, worktree, logDir };
}

const GREEN_SETUP = { rc: 0, exits: { select: 0, build: 0, "python-setup": 0, lint: 0, "test-repo": 0 } };

test("r5ix2 runner: a green gate runs setup, both daemon shards and clitui from the worktree and exits 0", () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "openrig-r5ix2-chain-"));
  try {
    const { r, calls, worktree, logDir } = runChain(root, { setup: GREEN_SETUP, "daemon-1": { rc: 0, exits: {} }, "daemon-2": { rc: 0, exits: {} }, clitui: { rc: 0, exits: {} } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(calls, PARTS.map((p) => `${worktree} graph run --file ${join(logDir, `graph-${p}.json`)}`));
    for (const p of PARTS) {
      assert.match(r.stdout, new RegExp(`^graph g999-${p} exit=0  `, "m"));
      assert.deepEqual(JSON.parse(readFileSync(join(logDir, `graph-${p}.json`), "utf8")), buildGateGraph({ ...BASE, worktree, logDir, part: p }));
      assert.match(readFileSync(join(logDir, `graph-${p}.out`), "utf8"), new RegExp(`packet g999-${p} complete`));
    }
    assert.match(r.stdout, /^graph-gate exit=0$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("r5ix2 runner: a red lint stops the chain before the suites; a red test-repo or suite still runs every suite", () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "openrig-r5ix2-chain-"));
  try {
    const lintRed = runChain(join(root, "a"), { setup: { rc: 2, from: "lint", exits: { select: 0, build: 0, "python-setup": 0, lint: 1 } } });
    assert.equal(lintRed.r.status, 1, lintRed.r.stdout + lintRed.r.stderr);
    assert.equal(lintRed.calls.length, 1);
    assert.match(lintRed.r.stdout, /resume: rig graph resume g999-setup --from lint/);
    assert.match(lintRed.r.stdout, /graph-gate: setup failed \(select=0 build=0 python-setup=0 lint=1\); the suites were not started/);
    assert.match(lintRed.r.stdout, /^graph-gate exit=1$/m);

    const headRefused = runChain(join(root, "b"), { setup: { rc: 2, from: "verify-head", exits: {} } });
    assert.equal(headRefused.r.status, 1);
    assert.equal(headRefused.calls.length, 1);
    assert.match(headRefused.r.stdout, /setup failed \(select=not run build=not run python-setup=not run lint=not run\)/);

    const repoRed = runChain(join(root, "c"), {
      setup: { rc: 2, from: "test-repo", exits: { select: 0, build: 0, "python-setup": 0, lint: 0, "test-repo": 1 } },
      "daemon-1": { rc: 2, from: "suite-daemon-1", exits: {} }, "daemon-2": { rc: 2, from: "census", exits: {} },
      clitui: { rc: 0, exits: {} },
    });
    assert.equal(repoRed.r.status, 1, repoRed.r.stdout + repoRed.r.stderr);
    assert.equal(repoRed.calls.length, 4);
    assert.match(repoRed.r.stdout, /^graph g999-setup exit=2 /m);
    assert.match(repoRed.r.stdout, /^graph g999-daemon-1 exit=2 /m);
    assert.match(repoRed.r.stdout, /resume: rig graph resume g999-daemon-1 --from suite-daemon-1/);
    assert.match(repoRed.r.stdout, /^graph g999-daemon-2 exit=2 /m);
    assert.match(repoRed.r.stdout, /resume: rig graph resume g999-daemon-2 --from census/);
    assert.match(repoRed.r.stdout, /^graph g999-clitui exit=0 /m);
    assert.match(repoRed.r.stdout, /^graph-gate exit=1$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("r5ix2 runner: refuses a used log dir and bad options before running any graph", () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "openrig-r5ix2-chain-"));
  try {
    const used = join(root, "gate");
    mkdirSync(used);
    writeFileSync(join(used, "lint.exit"), "0\n");
    const r = runChain(root, { setup: GREEN_SETUP }, used);
    assert.equal(r.r.status, 2, r.r.stdout + r.r.stderr);
    assert.match(r.r.stderr, /is not empty; each gate needs a fresh one/);
    assert.deepEqual(r.calls, []);
    const bad = spawnSync(process.execPath, [RUNNER, "run", "--sha", "abc", "--label", "g1", "--worktree", "/w", "--log-dir", "/l", "--heavy-run", "/h"], { encoding: "utf8" });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /sha must be a full 40-hex commit id/);
    const unknown = spawnSync(process.execPath, [RUNNER, "run", "--merge", "yes"], { encoding: "utf8" });
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /unknown or incomplete argument: --merge/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
