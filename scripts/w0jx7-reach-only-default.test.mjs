// workspaces-w0jx7: RED/GREEN proof for reach-only merge-gate default + --full override
// across both scripts/run-merge-gate.sh and scripts/merge-gate-graph.mjs.
import { hermeticGitEnv, scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { PARTS, buildGateGraph } from "./merge-gate-graph-core.mjs";
import {
  appendExcludedFlagsToCommand,
  makeFullSelectionPlan,
  resolveGateMode,
  summarizeSelectionPlan,
  validateSelectionPlan,
} from "./gate-selector-core.mjs";

scrubInheritedGitEnv();

const REPO_ROOT = resolve(import.meta.dirname, "..");
const GATE_SCRIPT = join(REPO_ROOT, "scripts", "run-merge-gate.sh");
const GRAPH_RUNNER = join(REPO_ROOT, "scripts", "merge-gate-graph.mjs");

function makeStubNpxBin(binDir, logFile) {
  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    join(binDir, "npx"),
    [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cwd: path.basename(process.cwd()), args: process.argv.slice(2) }) + "\\n");`,
      'const testDir = path.join(process.cwd(), "test");',
      'const excluded = new Set();',
      'for (let i = 0; i < process.argv.length; i++) if (process.argv[i] === "--exclude" && process.argv[i + 1]) excluded.add(process.argv[i + 1]);',
      'if (fs.existsSync(testDir)) {',
      '  for (const name of fs.readdirSync(testDir).sort()) {',
      '    if (name.includes("census") && name.endsWith(".test.ts") && !excluded.has("test/" + name)) {',
      '      console.log(" ✓ test/" + name + " (1 test) 1ms");',
      "    }",
      "  }",
      "}",
      'console.log(" Test Files  1 passed (1)");',
      'console.log("      Tests  1 passed (1)");',
    ].join("\n"),
    { mode: 0o755 },
  );
  return binDir;
}

function makeLeafFixtureRepo(root) {
  const wt = join(root, "wt");
  const nightlyDir = join(root, "nightly");
  mkdirSync(join(wt, "packages", "daemon", "src", "domain"), { recursive: true });
  mkdirSync(join(wt, "packages", "daemon", "test"), { recursive: true });
  mkdirSync(join(wt, "packages", "cli", "test"), { recursive: true });
  mkdirSync(join(wt, "packages", "tui", "test"), { recursive: true });
  mkdirSync(nightlyDir, { recursive: true });

  writeFileSync(join(wt, "package.json"), JSON.stringify({ name: "fixture" }));
  writeFileSync(join(wt, "packages", "daemon", "src", "domain", "leaf.ts"), "export function leafWork() { return 1; }\n");
  writeFileSync(join(wt, "packages", "daemon", "src", "domain", "event-bus.ts"), "export class EventBus {}\n");
  writeFileSync(join(wt, "packages", "daemon", "test", "alpha-census.test.ts"), "// census\n");
  writeFileSync(join(wt, "packages", "daemon", "test", "leaf-reach.real.test.ts"), 'import { leafWork } from "../src/domain/leaf.js";\nconsole.log(leafWork);\n');
  writeFileSync(join(wt, "packages", "daemon", "test", "unrelated.real.test.ts"), "// unrelated slow daemon test\n");
  writeFileSync(join(wt, "packages", "daemon", "test", "fast.test.ts"), "// fast unit test\n");
  writeFileSync(join(wt, "packages", "cli", "test", "cli-unrelated.real.test.ts"), "// unrelated slow cli test\n");
  writeFileSync(join(wt, "packages", "tui", "test", "tui-unrelated.real.test.ts"), "// unrelated slow tui test\n");

  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  writeFileSync(
    join(nightlyDir, "2026-12-18.md"),
    [
      "# Nightly full gate, 2026-12-18",
      "",
      "- **Verdict: GREEN**",
      "- release-7: `48558a35a7800adabf2882a759730f3bafd527a3`",
      `- Started ${nowIso}, ended ${nowIso}, wall 10s (0 min)`,
      "",
    ].join("\n"),
  );

  execFileSync("git", ["init", "-q"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["config", "user.email", "test@example.com"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["config", "user.name", "Test"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["add", "-A"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["commit", "-q", "-m", "base"], { env: hermeticGitEnv(), cwd: wt });
  const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { env: hermeticGitEnv(), cwd: wt, encoding: "utf8" }).trim();

  writeFileSync(join(wt, "packages", "daemon", "src", "domain", "leaf.ts"), "export function leafWork() { return 2; }\n");
  execFileSync("git", ["add", "-A"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["commit", "-q", "-m", "leaf edit"], { env: hermeticGitEnv(), cwd: wt });
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], { env: hermeticGitEnv(), cwd: wt, encoding: "utf8" }).trim();
  return { wt, nightlyDir, baseSha, headSha };
}

test("w0jx7-1: run-merge-gate.sh defaults to reach-only without --reach-only, and --full / MERGE_GATE_REACH_ONLY=0 runs the full suite", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-w0jx7-sh-"));
  try {
    const { wt, nightlyDir, baseSha } = makeLeafFixtureRepo(root);

    // 1. Default (no --reach-only, no MERGE_GATE_REACH_ONLY): MUST run reach-only, exclude unrelated slow files, log selected + NOT RUN + mode
    const defLog = join(root, "npx-default.jsonl");
    const defBin = makeStubNpxBin(join(root, "bin-default"), defLog);
    const defLogsDir = join(root, "logs-default");
    const rDef = spawnSync(
      "bash",
      [GATE_SCRIPT, "--worktree", wt, "--log-dir", defLogsDir, "--workers", "2", "--base", baseSha, "--nightly-dir", nightlyDir],
      {
        encoding: "utf8",
        env: {
          PATH: `${defBin}:${process.env.PATH ?? ""}`,
          HOME: process.env.HOME ?? "",
          MERGE_GATE_PYTHON_SETUP_CMD: "true",
          MERGE_GATE_BUILD_CMD: "true",
          MERGE_GATE_LINT_CMD: "true",
          MERGE_GATE_TEST_REPO_CMD: "true",
        },
      },
    );
    assert.equal(rDef.status, 0, rDef.stdout + rDef.stderr);
    assert.match(rDef.stdout, /gate-selector: mode=reach-only/);
    assert.match(rDef.stdout, /SELECTED slow \[daemon\]: test\/leaf-reach\.real\.test\.ts/);
    assert.match(rDef.stdout, /NOT RUN \[daemon\]: test\/unrelated\.real\.test\.ts/);
    assert.match(rDef.stdout, /gate-mode: reach-only/);
    assert.equal(existsSync(join(defLogsDir, "gate-selection.json")), true);
    const defInv = readFileSync(defLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)).sort((a, b) => a.cwd.localeCompare(b.cwd));
    assert.deepEqual(defInv, [
      { cwd: "cli", args: ["vitest", "run", "--maxWorkers=1", "--exclude", "test/cli-unrelated.real.test.ts"] },
      { cwd: "daemon", args: ["vitest", "run", "--maxWorkers=2", "--exclude", "test/unrelated.real.test.ts"] },
      { cwd: "tui", args: ["vitest", "run", "--maxWorkers=1", "--exclude", "test/tui-unrelated.real.test.ts"] },
    ]);

    // 2. Explicit --full override: zero --exclude, honest mode=full log
    const fullLog = join(root, "npx-full.jsonl");
    const fullBin = makeStubNpxBin(join(root, "bin-full"), fullLog);
    const rFull = spawnSync(
      "bash",
      [GATE_SCRIPT, "--worktree", wt, "--log-dir", join(root, "logs-full"), "--workers", "2", "--full", "--base", baseSha, "--nightly-dir", nightlyDir],
      {
        encoding: "utf8",
        env: {
          PATH: `${fullBin}:${process.env.PATH ?? ""}`,
          HOME: process.env.HOME ?? "",
          MERGE_GATE_PYTHON_SETUP_CMD: "true",
          MERGE_GATE_BUILD_CMD: "true",
          MERGE_GATE_LINT_CMD: "true",
          MERGE_GATE_TEST_REPO_CMD: "true",
        },
      },
    );
    assert.equal(rFull.status, 0, rFull.stdout + rFull.stderr);
    assert.match(rFull.stdout, /gate-selector: mode=full/);
    assert.match(rFull.stdout, /gate-mode: full/);
    const fullInv = readFileSync(fullLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)).sort((a, b) => a.cwd.localeCompare(b.cwd));
    assert.deepEqual(fullInv, [
      { cwd: "cli", args: ["vitest", "run", "--maxWorkers=1"] },
      { cwd: "daemon", args: ["vitest", "run", "--maxWorkers=2"] },
      { cwd: "tui", args: ["vitest", "run", "--maxWorkers=1"] },
    ]);

    // 3. MERGE_GATE_REACH_ONLY=0 override: zero --exclude, honest mode=full log
    const env0Log = join(root, "npx-env0.jsonl");
    const env0Bin = makeStubNpxBin(join(root, "bin-env0"), env0Log);
    const rEnv0 = spawnSync(
      "bash",
      [GATE_SCRIPT, "--worktree", wt, "--log-dir", join(root, "logs-env0"), "--workers", "2", "--base", baseSha, "--nightly-dir", nightlyDir],
      {
        encoding: "utf8",
        env: {
          PATH: `${env0Bin}:${process.env.PATH ?? ""}`,
          HOME: process.env.HOME ?? "",
          MERGE_GATE_REACH_ONLY: "0",
          MERGE_GATE_PYTHON_SETUP_CMD: "true",
          MERGE_GATE_BUILD_CMD: "true",
          MERGE_GATE_LINT_CMD: "true",
          MERGE_GATE_TEST_REPO_CMD: "true",
        },
      },
    );
    assert.equal(rEnv0.status, 0, rEnv0.stdout + rEnv0.stderr);
    assert.match(rEnv0.stdout, /gate-selector: mode=full/);
    const env0Inv = readFileSync(env0Log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).sort((a, b) => a.cwd.localeCompare(b.cwd));
    assert.deepEqual(env0Inv, [
      { cwd: "cli", args: ["vitest", "run", "--maxWorkers=1"] },
      { cwd: "daemon", args: ["vitest", "run", "--maxWorkers=2"] },
      { cwd: "tui", args: ["vitest", "run", "--maxWorkers=1"] },
    ]);

    // 4. Conflicting --full and --reach-only fails closed (exit 2)
    const rConflict = spawnSync("bash", [GATE_SCRIPT, "--worktree", wt, "--log-dir", join(root, "logs-conflict"), "--full", "--reach-only"], { encoding: "utf8" });
    assert.equal(rConflict.status, 2);
    assert.match(rConflict.stderr, /cannot pass both --reach-only and --full/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("w0jx7-2: default reach-only falls back to full suite on missing nightly, stale (>26h) nightly, RED nightly, shared artery, and selector error", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-w0jx7-fb-"));
  try {
    const { wt, nightlyDir, baseSha } = makeLeafFixtureRepo(root);
    const missingDir = join(root, "no-such-nightly");
    const staleDir = join(root, "stale-nightly");
    const redDir = join(root, "red-nightly");
    mkdirSync(staleDir, { recursive: true });
    mkdirSync(redDir, { recursive: true });
    const oldIso = new Date(Date.now() - 27 * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const freshIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    writeFileSync(join(staleDir, "2026-12-16.md"), `# Nightly full gate, 2026-12-16\n\n- **Verdict: GREEN**\n- Started ${oldIso}, ended ${oldIso}, wall 10s (0 min)\n`);
    writeFileSync(join(redDir, "2026-12-18.md"), `# Nightly full gate, 2026-12-18\n\n- **Verdict: RED (gate exit 1)**\n- Started ${freshIso}, ended ${freshIso}, wall 10s (0 min)\n`);

    for (const [label, dir, pat] of [
      ["missing", missingDir, /nightly MISSING/],
      ["stale", staleDir, /nightly STALE/],
      ["red", redDir, /nightly RED/],
    ]) {
      const log = join(root, `npx-${label}.jsonl`);
      const bin = makeStubNpxBin(join(root, `bin-${label}`), log);
      const r = spawnSync(
        "bash",
        [GATE_SCRIPT, "--worktree", wt, "--log-dir", join(root, `logs-${label}`), "--workers", "2", "--base", baseSha, "--nightly-dir", dir],
        {
          encoding: "utf8",
          env: {
            PATH: `${bin}:${process.env.PATH ?? ""}`,
            HOME: process.env.HOME ?? "",
            MERGE_GATE_PYTHON_SETUP_CMD: "true",
            MERGE_GATE_BUILD_CMD: "true",
            MERGE_GATE_LINT_CMD: "true",
            MERGE_GATE_TEST_REPO_CMD: "true",
          },
        },
      );
      assert.equal(r.status, 0, `${label}: ${r.stdout}${r.stderr}`);
      assert.match(r.stdout, /gate-selector: mode=full/);
      assert.match(r.stdout, pat);
      assert.match(r.stdout, /gate-mode: full/);
      const inv = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).sort((a, b) => a.cwd.localeCompare(b.cwd));
      assert.deepEqual(inv, [
        { cwd: "cli", args: ["vitest", "run", "--maxWorkers=1"] },
        { cwd: "daemon", args: ["vitest", "run", "--maxWorkers=2"] },
        { cwd: "tui", args: ["vitest", "run", "--maxWorkers=1"] },
      ]);
    }

    // Shared artery touch falls back to full under default mode (no --reach-only needed)
    writeFileSync(join(wt, "packages", "daemon", "src", "domain", "event-bus.ts"), "export class EventBus { v = 2; }\n");
    execFileSync("git", ["add", "-A"], { env: hermeticGitEnv(), cwd: wt });
    execFileSync("git", ["commit", "-q", "-m", "touch artery"], { env: hermeticGitEnv(), cwd: wt });
    const artLog = join(root, "npx-artery.jsonl");
    const artBin = makeStubNpxBin(join(root, "bin-artery"), artLog);
    const rArt = spawnSync(
      "bash",
      [GATE_SCRIPT, "--worktree", wt, "--log-dir", join(root, "logs-artery"), "--workers", "2", "--base", baseSha, "--nightly-dir", nightlyDir],
      {
        encoding: "utf8",
        env: {
          PATH: `${artBin}:${process.env.PATH ?? ""}`,
          HOME: process.env.HOME ?? "",
          MERGE_GATE_PYTHON_SETUP_CMD: "true",
          MERGE_GATE_BUILD_CMD: "true",
          MERGE_GATE_LINT_CMD: "true",
          MERGE_GATE_TEST_REPO_CMD: "true",
        },
      },
    );
    assert.equal(rArt.status, 0, rArt.stdout + rArt.stderr);
    assert.match(rArt.stdout, /gate-selector: mode=full/);
    assert.match(rArt.stdout, /event-bus/);
    assert.match(rArt.stdout, /gate-mode: full/);
    const artInv = readFileSync(artLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)).sort((a, b) => a.cwd.localeCompare(b.cwd));
    assert.deepEqual(artInv, [
      { cwd: "cli", args: ["vitest", "run", "--maxWorkers=1"] },
      { cwd: "daemon", args: ["vitest", "run", "--maxWorkers=2"] },
      { cwd: "tui", args: ["vitest", "run", "--maxWorkers=1"] },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("w0jx7-3: --stage select + suite stages pin one headRef selection across shards and fail closed on HEAD drift", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-w0jx7-stage-"));
  try {
    const { wt, nightlyDir, baseSha, headSha } = makeLeafFixtureRepo(root);
    const logs = join(root, "logs");
    const binLog = join(root, "npx-stage.jsonl");
    const bin = makeStubNpxBin(join(root, "bin-stage"), binLog);
    const env = { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: process.env.HOME ?? "" };

    const rSel = spawnSync("bash", [GATE_SCRIPT, "--stage", "select", "--worktree", wt, "--log-dir", logs, "--workers", "2", "--base", baseSha, "--nightly-dir", nightlyDir], { encoding: "utf8", env });
    assert.equal(rSel.status, 0, rSel.stdout + rSel.stderr);
    assert.match(rSel.stdout, /gate-selector: mode=reach-only/);
    const selJson = JSON.parse(readFileSync(join(logs, "gate-selection.json"), "utf8"));
    assert.equal(selJson.mode, "reach-only");
    assert.equal(selJson.headRef, headSha);

    for (const stage of ["suite-daemon-1", "suite-daemon-2", "suite-cli", "suite-tui"]) {
      const r = spawnSync("bash", [GATE_SCRIPT, "--stage", stage, "--worktree", wt, "--log-dir", logs, "--workers", "2", "--base", baseSha, "--nightly-dir", nightlyDir], { encoding: "utf8", env });
      assert.equal(r.status, 0, `${stage}: ${r.stdout}${r.stderr}`);
    }
    const inv = readFileSync(binLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(inv, [
      { cwd: "daemon", args: ["vitest", "run", "--maxWorkers=2", "--shard=1/2", "--exclude", "test/unrelated.real.test.ts"] },
      { cwd: "daemon", args: ["vitest", "run", "--maxWorkers=2", "--shard=2/2", "--exclude", "test/unrelated.real.test.ts"] },
      { cwd: "cli", args: ["vitest", "run", "--maxWorkers=1", "--exclude", "test/cli-unrelated.real.test.ts"] },
      { cwd: "tui", args: ["vitest", "run", "--maxWorkers=1", "--exclude", "test/tui-unrelated.real.test.ts"] },
    ]);

    // Tamper headRef in gate-selection.json -> suite stage MUST fail closed to full suite (zero --exclude)
    const driftLogs = join(root, "logs-drift");
    mkdirSync(driftLogs, { recursive: true });
    writeFileSync(join(driftLogs, "gate-selection.json"), JSON.stringify({ ...selJson, headRef: "0".repeat(40) }));
    const driftBinLog = join(root, "npx-drift.jsonl");
    const driftBin = makeStubNpxBin(join(root, "bin-drift"), driftBinLog);
    const rDrift = spawnSync("bash", [GATE_SCRIPT, "--stage", "suite-daemon-1", "--worktree", wt, "--log-dir", driftLogs, "--workers", "2"], {
      encoding: "utf8",
      env: { PATH: `${driftBin}:${process.env.PATH ?? ""}`, HOME: process.env.HOME ?? "" },
    });
    assert.equal(rDrift.status, 0, rDrift.stdout + rDrift.stderr);
    assert.match(rDrift.stderr, /gate-selector: fallback:.*headRef/i);
    const driftInv = readFileSync(driftBinLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(driftInv, [{ cwd: "daemon", args: ["vitest", "run", "--maxWorkers=2", "--shard=1/2"] }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("w0jx7-4: merge-gate-graph.mjs defaults to reach-only (with select stage) and honors --full / MERGE_GATE_REACH_ONLY=0", () => {
  const sha = "5499bd91f1c94f1b4392d698f38528238855a194";
  const opts = { sha, label: "g999", worktree: "/w/cos-release7", logDir: "/w/gates/g999", heavyRun: "/w/heavy-run", workers: 6 };

  // Default graph: reach-only, setup includes select node before build, suite stages pass --reach-only
  const setupDefault = buildGateGraph({ ...opts, part: "setup" });
  assert.match(setupDefault.label, /\(reach-only\)/);
  assert.equal(setupDefault.nodes.some((n) => n.id === "select"), true);
  const selectNode = setupDefault.nodes.find((n) => n.id === "select");
  assert.ok(selectNode.argv.includes("--stage") && selectNode.argv.includes("select"));
  assert.ok(selectNode.argv.includes("--reach-only"));

  const d1Default = buildGateGraph({ ...opts, part: "daemon-1" });
  assert.match(d1Default.label, /\(reach-only\)/);
  const d1Node = d1Default.nodes.find((n) => n.id === "suite-daemon-1");
  assert.ok(d1Node.argv.includes("--reach-only"));
  assert.ok(!d1Node.argv.includes("--full"));

  // Explicit full: setup select + suite stages pass --full and label says (full)
  const setupFull = buildGateGraph({ ...opts, part: "setup", full: true });
  assert.match(setupFull.label, /\(full\)/);
  const selectFull = setupFull.nodes.find((n) => n.id === "select");
  assert.ok(selectFull.argv.includes("--full"));
  const d1Full = buildGateGraph({ ...opts, part: "daemon-1", full: true });
  assert.match(d1Full.label, /\(full\)/);
  assert.ok(d1Full.nodes.find((n) => n.id === "suite-daemon-1").argv.includes("--full"));

  // CLI print & env MERGE_GATE_REACH_ONLY=0
  const rPrintDef = spawnSync(process.execPath, [GRAPH_RUNNER, "print", "--part", "daemon-1", "--sha", sha, "--label", "g999", "--worktree", "/w/wt", "--log-dir", "/w/log", "--heavy-run", "/w/hr"], { encoding: "utf8" });
  assert.equal(rPrintDef.status, 0, rPrintDef.stderr);
  assert.match(JSON.parse(rPrintDef.stdout).label, /\(reach-only\)/);

  const rPrintFull = spawnSync(process.execPath, [GRAPH_RUNNER, "print", "--part", "daemon-1", "--sha", sha, "--label", "g999", "--worktree", "/w/wt", "--log-dir", "/w/log", "--heavy-run", "/w/hr", "--full"], { encoding: "utf8" });
  assert.equal(rPrintFull.status, 0, rPrintFull.stderr);
  assert.match(JSON.parse(rPrintFull.stdout).label, /\(full\)/);

  const rPrintEnv0 = spawnSync(process.execPath, [GRAPH_RUNNER, "print", "--part", "daemon-1", "--sha", sha, "--label", "g999", "--worktree", "/w/wt", "--log-dir", "/w/log", "--heavy-run", "/w/hr"], {
    encoding: "utf8",
    env: { ...process.env, MERGE_GATE_REACH_ONLY: "0" },
  });
  assert.equal(rPrintEnv0.status, 0, rPrintEnv0.stderr);
  assert.match(JSON.parse(rPrintEnv0.stdout).label, /\(full\)/);

  // Conflicting --full and --reach-only fails closed
  const rBad = spawnSync(process.execPath, [GRAPH_RUNNER, "print", "--part", "setup", "--sha", sha, "--label", "g999", "--worktree", "/w/wt", "--log-dir", "/w/log", "--heavy-run", "/w/hr", "--full", "--reach-only"], { encoding: "utf8" });
  assert.equal(rBad.status, 2);

  // Runner prints explicit mode in final summary line
  const root = mkdtempSync(join(tmpdir(), "openrig-w0jx7-graph-run-"));
  try {
    const wt = join(root, "wt");
    const logDir = join(root, "gate");
    mkdirSync(wt, { recursive: true });
    const fakeScript = join(root, "fake-rig.cjs");
    writeFileSync(fakeScript, `
const fs = require("node:fs"); const path = require("node:path");
const spec = JSON.parse(fs.readFileSync(process.argv[5], "utf8"));
const logDir = spec.nodes[0].argv[spec.nodes[0].argv.indexOf("--log-dir") + 1];
if (spec.graph_id.endsWith("-setup")) {
  for (const s of ["select", "build", "python-setup", "lint", "test-repo"]) fs.writeFileSync(path.join(logDir, s + ".exit"), "0\\n");
  fs.writeFileSync(path.join(logDir, "gate-selection.json"), JSON.stringify({
    mode: "reach-only", headRef: ${JSON.stringify(sha)}, fallbackReasons: [],
    packages: { daemon: { excludedSlow: [{ pkgRel: "test/unrelated.real.test.ts" }] }, cli: { excludedSlow: [] }, tui: { excludedSlow: [] } },
  }));
}
console.log("packet " + spec.graph_id + " complete");
process.exit(0);
`.trimStart());
    const bin = join(root, "rig");
    writeFileSync(bin, `#!/bin/sh\nexec node "${fakeScript}" "$@"\n`);
    chmodSync(bin, 0o755);
    const rRun = spawnSync(process.execPath, [GRAPH_RUNNER, "run", "--sha", sha, "--label", "g999", "--worktree", wt, "--log-dir", logDir, "--heavy-run", "/w/hr", "--workers", "6"], {
      encoding: "utf8",
      env: { PATH: `${dirname(bin)}:${process.env.PATH ?? ""}` },
    });
    assert.equal(rRun.status, 0, rRun.stdout + rRun.stderr);
    assert.match(rRun.stdout, /^graph-gate mode=reach-only \(excluded 1 slow files: daemon=1 cli=0 tui=0\) exit=0$/m);
    assert.equal(PARTS.length, 4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("w0jx7-5: F001 fail-closed HEAD pinning rejects empty HEAD (non-git worktree) and missing/non-40-hex headRef", () => {
  const validSha = "5499bd91f1c94f1b4392d698f38528238855a194";
  const reachPlan = {
    mode: "reach-only",
    headRef: validSha,
    packages: {
      daemon: { excludedSlow: [{ pkgRel: "test/important.real.test.ts" }] },
      cli: { excludedSlow: [] },
      tui: { excludedSlow: [] },
    },
  };

  // Pure core: empty expectedHead or null/short headRef MUST fail closed with HEAD_DRIFT
  assert.equal(validateSelectionPlan(reachPlan, "").ok, false);
  assert.equal(validateSelectionPlan(reachPlan, "").code, "HEAD_DRIFT");
  assert.equal(validateSelectionPlan({ ...reachPlan, headRef: null }, "").ok, false);
  assert.equal(validateSelectionPlan({ ...reachPlan, headRef: null }, "").code, "HEAD_DRIFT");
  assert.equal(validateSelectionPlan({ ...reachPlan, headRef: "not-a-sha" }, validSha).code, "HEAD_DRIFT");
  assert.equal(appendExcludedFlagsToCommand("npx vitest run", { ...reachPlan, headRef: null }, "daemon", "").ok, false);
  assert.equal(validateSelectionPlan(reachPlan, validSha).ok, true);

  // Live shell counterexample: non-git --worktree with pre-existing reach-only gate-selection.json (headRef: null)
  const root = mkdtempSync(join(tmpdir(), "openrig-w0jx7-f001-"));
  try {
    const nonGitWt = join(root, "non-git-wt");
    const logs = join(root, "logs");
    mkdirSync(join(nonGitWt, "packages", "daemon", "test"), { recursive: true });
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, "gate-selection.json"), JSON.stringify({ ...reachPlan, headRef: null }));
    const binLog = join(root, "npx-f001.jsonl");
    const bin = makeStubNpxBin(join(root, "bin-f001"), binLog);
    const r = spawnSync("bash", [GATE_SCRIPT, "--stage", "suite-daemon-1", "--worktree", nonGitWt, "--log-dir", logs, "--workers", "2"], {
      encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: process.env.HOME ?? "" },
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stderr, /gate-selector: fallback:.*headRef/i);
    const inv = readFileSync(binLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(inv, [{ cwd: "daemon", args: ["vitest", "run", "--maxWorkers=2", "--shard=1/2"] }]);

    // Same-HEAD stale reach-only plan MUST be overwritten with mode=full when selector exits non-zero
    const { wt, headSha } = makeLeafFixtureRepo(join(root, "same-head-fixture"));
    const fakeScripts = join(root, "fake-scripts");
    mkdirSync(fakeScripts, { recursive: true });
    for (const f of ["run-merge-gate.sh", "gate-selection-plan.mjs", "gate-selector-core.mjs"]) {
      writeFileSync(join(fakeScripts, f), readFileSync(join(REPO_ROOT, "scripts", f), "utf8"));
    }
    writeFileSync(join(fakeScripts, "gate-selector.mjs"), 'process.stderr.write("selector boom\\n"); process.exit(2);\n');
    const sameHeadLogs = join(root, "logs-same-head");
    mkdirSync(sameHeadLogs, { recursive: true });
    writeFileSync(join(sameHeadLogs, "gate-selection.json"), JSON.stringify({ ...reachPlan, headRef: headSha }));
    const shBinLog = join(root, "npx-same-head.jsonl");
    const shBin = makeStubNpxBin(join(root, "bin-same-head"), shBinLog);
    const shEnv = { PATH: `${shBin}:${process.env.PATH ?? ""}`, HOME: process.env.HOME ?? "" };
    const rSelErr = spawnSync("bash", [join(fakeScripts, "run-merge-gate.sh"), "--stage", "select", "--worktree", wt, "--log-dir", sameHeadLogs, "--workers", "2"], { encoding: "utf8", env: shEnv });
    assert.equal(rSelErr.status, 0, rSelErr.stdout + rSelErr.stderr);
    assert.equal(JSON.parse(readFileSync(join(sameHeadLogs, "gate-selection.json"), "utf8")).mode, "full");
    const rSuiteErr = spawnSync("bash", [join(fakeScripts, "run-merge-gate.sh"), "--stage", "suite-daemon-1", "--worktree", wt, "--log-dir", sameHeadLogs, "--workers", "2"], { encoding: "utf8", env: shEnv });
    assert.equal(rSuiteErr.status, 0, rSuiteErr.stdout + rSuiteErr.stderr);
    const shInv = readFileSync(shBinLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(shInv, [{ cwd: "daemon", args: ["vitest", "run", "--maxWorkers=2", "--shard=1/2"] }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("w0jx7-6: F002 unified selection-plan schema, corrupt/drifted/missing summary handling, and env validation parity", () => {
  const validSha = "5499bd91f1c94f1b4392d698f38528238855a194";

  // 1. Canonical full-plan schema matches selectGatePlan shape
  const fullPlan = makeFullSelectionPlan({ headRef: validSha, reason: "explicit --full" });
  assert.equal(fullPlan.mode, "full");
  assert.equal(fullPlan.headRef, validSha);
  assert.equal("baseRef" in fullPlan, true);
  assert.deepEqual(fullPlan.changedFiles, []);
  assert.deepEqual(fullPlan.changedIdentifiers, []);
  assert.deepEqual(fullPlan.arteryHits, []);
  assert.equal(typeof fullPlan.nightly.status, "string");
  for (const pkg of ["daemon", "cli", "tui"]) {
    assert.equal(fullPlan.packages[pkg].total, 0);
    assert.equal(fullPlan.packages[pkg].censusCount, 0);
    assert.equal(fullPlan.packages[pkg].fastCount, 0);
    assert.equal(fullPlan.packages[pkg].slowTotal, 0);
    assert.deepEqual(fullPlan.packages[pkg].selectedSlow, []);
    assert.deepEqual(fullPlan.packages[pkg].excludedSlow, []);
  }

  // 2. Corrupt non-array excludedSlow and mismatched headRef never report mode=reach-only
  const corruptSummary = summarizeSelectionPlan(
    {
      mode: "reach-only",
      headRef: validSha,
      packages: { daemon: { excludedSlow: "corrupt" }, cli: { excludedSlow: [] }, tui: { excludedSlow: [] } },
    },
    { expectedHead: validSha },
  );
  assert.equal(corruptSummary.mode, "full");
  assert.match(corruptSummary.label, /invalid gate-selection\.json/);

  const driftSummary = summarizeSelectionPlan(
    {
      mode: "reach-only",
      headRef: "0".repeat(40),
      packages: { daemon: { excludedSlow: [{ pkgRel: "test/a.real.test.ts" }] }, cli: { excludedSlow: [] }, tui: { excludedSlow: [] } },
    },
    { expectedHead: validSha },
  );
  assert.equal(driftSummary.mode, "full");
  assert.match(driftSummary.label, /headRef mismatch/);

  // 3. Missing gate-selection.json reports mode=unselected (never falsely claims mode=full)
  const missingSummary = summarizeSelectionPlan(null, { missing: true });
  assert.equal(missingSummary.mode, "unselected");
  assert.match(missingSummary.label, /^mode=unselected \(no gate-selection\.json\)$/);

  // 4. MERGE_GATE_REACH_ONLY=bogus with --full fails closed (exit 2) identically in core, sh, and graph runner
  assert.equal(resolveGateMode({ envReachOnly: "bogus", sawFull: true }).ok, false);
  const root = mkdtempSync(join(tmpdir(), "openrig-w0jx7-f002-"));
  try {
    const rSh = spawnSync("bash", [GATE_SCRIPT, "--worktree", root, "--log-dir", join(root, "logs-sh"), "--full"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", MERGE_GATE_REACH_ONLY: "bogus" },
    });
    assert.equal(rSh.status, 2);
    assert.match(rSh.stderr, /MERGE_GATE_REACH_ONLY must be 0 or 1/);

    // --help prints usage even when MERGE_GATE_REACH_ONLY is invalid
    const rHelp = spawnSync("bash", [GATE_SCRIPT, "--help"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", MERGE_GATE_REACH_ONLY: "bogus" },
    });
    assert.equal(rHelp.status, 0, rHelp.stderr);
    assert.match(rHelp.stdout, /run-merge-gate\.sh/);

    const rGraph = spawnSync(
      process.execPath,
      [GRAPH_RUNNER, "print", "--part", "setup", "--sha", validSha, "--label", "g999", "--worktree", "/w/wt", "--log-dir", "/w/log", "--heavy-run", "/w/hr", "--full"],
      {
        encoding: "utf8",
        env: { ...process.env, MERGE_GATE_REACH_ONLY: "bogus" },
      },
    );
    assert.equal(rGraph.status, 2);
    assert.match(rGraph.stderr, /MERGE_GATE_REACH_ONLY must be 0 or 1/);

    // 5. Explicit --full --stage select writes full canonical schema
    const logsFull = join(root, "logs-full-schema");
    const rSelFull = spawnSync("bash", [GATE_SCRIPT, "--stage", "select", "--worktree", root, "--log-dir", logsFull, "--full"], { encoding: "utf8" });
    assert.equal(rSelFull.status, 0, rSelFull.stdout + rSelFull.stderr);
    const written = JSON.parse(readFileSync(join(logsFull, "gate-selection.json"), "utf8"));
    assert.equal(written.mode, "full");
    assert.equal("baseRef" in written, true);
    assert.deepEqual(written.changedFiles, []);
    assert.deepEqual(written.arteryHits, []);
    assert.equal(typeof written.nightly.status, "string");
    assert.equal(typeof written.packages.daemon.total, "number");

    // 6. merge-gate-graph.mjs setup failure before select writes mode=unselected (not mode=full)
    const wt = join(root, "wt-halt");
    const logDir = join(root, "gate-halt");
    mkdirSync(wt, { recursive: true });
    const fakeScript = join(root, "fake-rig-halt.cjs");
    writeFileSync(fakeScript, "console.log('verify-head failed'); process.exit(1);\n");
    const bin = join(root, "rig");
    writeFileSync(bin, `#!/bin/sh\nexec node "${fakeScript}" "$@"\n`);
    chmodSync(bin, 0o755);
    const rHalt = spawnSync(process.execPath, [GRAPH_RUNNER, "run", "--sha", validSha, "--label", "g999", "--worktree", wt, "--log-dir", logDir, "--heavy-run", "/w/hr", "--workers", "6"], {
      encoding: "utf8",
      env: { PATH: `${dirname(bin)}:${process.env.PATH ?? ""}` },
    });
    assert.equal(rHalt.status, 1);
    assert.match(rHalt.stdout, /^graph-gate mode=unselected \(no gate-selection\.json\) exit=1$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
