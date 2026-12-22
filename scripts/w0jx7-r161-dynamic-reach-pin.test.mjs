// workspaces-w0jx7 (R161 behavioural RED/GREEN pin):
// Drives selection ONLY through the public run-merge-gate.sh entrypoint and
// selectGatePlan() — zero imports of newly added internal helpers — so this file
// runs unmodified at 57762ed978 (RED on built-in + external subprocess helpers),
// at 4b3e5723b4 (RED on external subprocess helper + unallowed bare imports),
// and GREEN at the allowlist fix.
import { hermeticGitEnv, scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { selectGatePlan } from "./gate-selector-core.mjs";

scrubInheritedGitEnv();

const REPO_ROOT = resolve(import.meta.dirname, "..");
const GATE_SCRIPT = join(REPO_ROOT, "scripts", "run-merge-gate.sh");

/**
 * @param {string} binDir
 * @param {string} logFile
 */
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

/**
 * @param {string} root
 * @param {string} runtimeTestFile
 * @param {string} runtimeTestSource
 * @param {(wt: string) => void} [extraSetup]
 */
function makeSubprocessFixture(root, runtimeTestFile, runtimeTestSource, extraSetup) {
  const wt = join(root, "wt");
  const nightlyDir = join(root, "nightly");
  mkdirSync(join(wt, "packages", "daemon", "src", "domain"), { recursive: true });
  mkdirSync(join(wt, "packages", "daemon", "test"), { recursive: true });
  mkdirSync(join(wt, "packages", "cli", "test"), { recursive: true });
  mkdirSync(join(wt, "packages", "tui", "test"), { recursive: true });
  mkdirSync(nightlyDir, { recursive: true });

  writeFileSync(join(wt, "package.json"), JSON.stringify({ name: "fixture-r161", type: "module" }));
  writeFileSync(join(wt, "packages", "daemon", "src", "domain", "leaf.mjs"), "export function leafWork() { return 1; }\n");
  writeFileSync(
    join(wt, "packages", "daemon", "src", "domain", "runner.mjs"),
    'import { leafWork } from "./leaf.mjs";\nprocess.stdout.write(String(leafWork()));\n',
  );
  writeFileSync(
    join(wt, "packages", "daemon", "src", "domain", "other.mjs"),
    'export function unrelatedPure(s) { const m = /ok/.exec(s); return m ? 42 : 0; }\n',
  );
  writeFileSync(join(wt, "packages", "daemon", "test", "alpha-census.test.ts"), "// census\n");
  // Direct-import slow control
  writeFileSync(
    join(wt, "packages", "daemon", "test", "direct.real.test.ts"),
    'import { leafWork } from "../src/domain/leaf.mjs";\nconsole.log(leafWork());\n',
  );
  // Runtime subprocess slow test under test
  writeFileSync(join(wt, "packages", "daemon", "test", runtimeTestFile), runtimeTestSource);
  // Pure non-spawning non-reaching slow test (only allowlisted externals + clean leaf; MUST stay NOT RUN)
  writeFileSync(
    join(wt, "packages", "daemon", "test", "pure-unrelated.real.test.ts"),
    [
      'import assert from "node:assert/strict";',
      'import { unrelatedPure } from "../src/domain/other.mjs";',
      'assert.equal(unrelatedPure("ok"), 42);',
      "",
    ].join("\n"),
  );

  if (extraSetup) extraSetup(wt);

  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  writeFileSync(
    join(nightlyDir, "2026-12-18.md"),
    `# Nightly full gate, 2026-12-18\n\n- **Verdict: GREEN**\n- release-7: \`1504411aed946ec3212fef92ba5c39738d048b9e\`\n- Started ${nowIso}, ended ${nowIso}, wall 10s (0 min)\n`,
  );

  execFileSync("git", ["init", "-q"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["config", "user.email", "test@example.com"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["config", "user.name", "Test"], { env: hermeticGitEnv(), cwd: wt });
  writeFileSync(join(wt, ".gitignore"), "node_modules/\n");
  execFileSync("git", ["add", "-A"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["commit", "-q", "-m", "base"], { env: hermeticGitEnv(), cwd: wt });
  const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { env: hermeticGitEnv(), cwd: wt, encoding: "utf8" }).trim();

  const runtimePath = join(wt, "packages", "daemon", "test", runtimeTestFile);
  const baseRun = spawnSync(process.execPath, [runtimePath], { encoding: "utf8" });
  assert.equal(baseRun.status, 0, baseRun.stdout + baseRun.stderr);
  assert.match(baseRun.stdout, /pass 1/);

  writeFileSync(join(wt, "packages", "daemon", "src", "domain", "leaf.mjs"), "export function leafWork() { return 2; }\n");
  execFileSync("git", ["add", "-A"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["commit", "-q", "-m", "change leaf"], { env: hermeticGitEnv(), cwd: wt });

  const headRun = spawnSync(process.execPath, [runtimePath], { encoding: "utf8" });
  assert.notEqual(headRun.status, 0, `${runtimeTestFile} must fail at head after leaf change`);
  assert.match(headRun.stdout, /fail 1/);

  return { wt, nightlyDir, baseSha };
}

test("r161-pin-1: built-in subprocess runner test is SELECTED under default reach-only while pure unrelated stays NOT RUN (RED at 57762ed978)", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-r161-p1-"));
  try {
    const runtimeSource = [
      'import assert from "node:assert/strict";',
      'import { execFileSync } from "node:child_process";',
      'import { join } from "node:path";',
      'import test from "node:test";',
      'test("built-in subprocess runner reflects leaf", () => {',
      '  const runner = join(import.meta.dirname, "..", "src", "domain", "runner.mjs");',
      '  const out = execFileSync(process.execPath, [runner], { encoding: "utf8" }).trim();',
      '  assert.equal(out, "1");',
      "});",
      "",
    ].join("\n");
    const { wt, nightlyDir, baseSha } = makeSubprocessFixture(root, "runtime.real.test.ts", runtimeSource);

    const npxLog = join(root, "npx.jsonl");
    const npxBin = makeStubNpxBin(join(root, "bin"), npxLog);
    const r = spawnSync(
      "bash",
      [GATE_SCRIPT, "--worktree", wt, "--log-dir", join(root, "logs"), "--workers", "2", "--base", baseSha, "--nightly-dir", nightlyDir],
      {
        encoding: "utf8",
        env: {
          PATH: `${npxBin}:${process.env["PATH"] ?? ""}`,
          HOME: process.env["HOME"] ?? "",
          MERGE_GATE_PYTHON_SETUP_CMD: "true",
          MERGE_GATE_BUILD_CMD: "true",
          MERGE_GATE_LINT_CMD: "true",
          MERGE_GATE_TEST_REPO_CMD: "true",
        },
      },
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /gate-selector: mode=reach-only/);
    assert.match(r.stdout, /SELECTED slow \[daemon\]: test\/direct\.real\.test\.ts/);
    assert.match(r.stdout, /SELECTED slow \[daemon\]: test\/runtime\.real\.test\.ts/);
    assert.match(r.stdout, /NOT RUN \[daemon\]: test\/pure-unrelated\.real\.test\.ts/);
    assert.doesNotMatch(r.stdout, /NOT RUN \[daemon\]: test\/runtime\.real\.test\.ts/);

    const daemonInv = readFileSync(npxLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.cwd === "daemon");
    assert.deepEqual(daemonInv, {
      cwd: "daemon",
      args: ["vitest", "run", "--maxWorkers=2", "--exclude", "test/pure-unrelated.real.test.ts"],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("r161-pin-2: external process-helper (shelljs.exec) test is SELECTED under default shell and staged graph gates while pure unrelated stays NOT RUN (RED at 57762ed978 and 4b3e5723b4)", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-r161-p2-"));
  try {
    const shelljsTestSource = [
      'import assert from "node:assert/strict";',
      'import { join } from "node:path";',
      'import test from "node:test";',
      'import shell from "shelljs";',
      'test("external shelljs helper runs runner importing leaf", () => {',
      '  const runner = join(import.meta.dirname, "..", "src", "domain", "runner.mjs");',
      '  const res = shell.exec(`node "${runner}"`);',
      '  assert.equal(res.stdout.trim(), "1");',
      "});",
      "",
    ].join("\n");
    /** @param {string} wt */
    const installLocalShelljs = (wt) => {
      const pkgDir = join(wt, "node_modules", "shelljs");
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "shelljs", type: "module", main: "index.mjs" }));
      writeFileSync(
        join(pkgDir, "index.mjs"),
        [
          'import { execSync } from "node:child_process";',
          "export default {",
          '  exec(cmd) { return { code: 0, stdout: execSync(cmd, { encoding: "utf8" }) }; },',
          "};",
          "",
        ].join("\n"),
      );
    };
    const { wt, nightlyDir, baseSha } = makeSubprocessFixture(root, "shelljs-runtime.real.test.ts", shelljsTestSource, installLocalShelljs);

    // 1. Default shell entrypoint
    const npxLog = join(root, "npx-sh.jsonl");
    const npxBin = makeStubNpxBin(join(root, "bin-sh"), npxLog);
    const r = spawnSync(
      "bash",
      [GATE_SCRIPT, "--worktree", wt, "--log-dir", join(root, "logs-sh"), "--workers", "2", "--base", baseSha, "--nightly-dir", nightlyDir],
      {
        encoding: "utf8",
        env: {
          PATH: `${npxBin}:${process.env["PATH"] ?? ""}`,
          HOME: process.env["HOME"] ?? "",
          MERGE_GATE_PYTHON_SETUP_CMD: "true",
          MERGE_GATE_BUILD_CMD: "true",
          MERGE_GATE_LINT_CMD: "true",
          MERGE_GATE_TEST_REPO_CMD: "true",
        },
      },
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /gate-selector: mode=reach-only/);
    assert.match(r.stdout, /SELECTED slow \[daemon\]: test\/direct\.real\.test\.ts/);
    assert.match(r.stdout, /SELECTED slow \[daemon\]: test\/shelljs-runtime\.real\.test\.ts/);
    assert.match(r.stdout, /NOT RUN \[daemon\]: test\/pure-unrelated\.real\.test\.ts/);
    assert.doesNotMatch(r.stdout, /NOT RUN \[daemon\]: test\/shelljs-runtime\.real\.test\.ts/);

    const daemonInv = readFileSync(npxLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.cwd === "daemon");
    assert.deepEqual(daemonInv, {
      cwd: "daemon",
      args: ["vitest", "run", "--maxWorkers=2", "--exclude", "test/pure-unrelated.real.test.ts"],
    });

    // 2. Staged graph entrypoint (--stage select + --stage suite-daemon-1)
    const stageLogs = join(root, "logs-stage");
    const stageNpxLog = join(root, "npx-stage.jsonl");
    const stageBin = makeStubNpxBin(join(root, "bin-stage"), stageNpxLog);
    const stageEnv = { PATH: `${stageBin}:${process.env["PATH"] ?? ""}`, HOME: process.env["HOME"] ?? "" };
    const rSel = spawnSync("bash", [GATE_SCRIPT, "--stage", "select", "--worktree", wt, "--log-dir", stageLogs, "--workers", "2", "--base", baseSha, "--nightly-dir", nightlyDir], { encoding: "utf8", env: stageEnv });
    assert.equal(rSel.status, 0, rSel.stdout + rSel.stderr);
    const rD1 = spawnSync("bash", [GATE_SCRIPT, "--stage", "suite-daemon-1", "--worktree", wt, "--log-dir", stageLogs, "--workers", "2", "--base", baseSha, "--nightly-dir", nightlyDir], { encoding: "utf8", env: stageEnv });
    assert.equal(rD1.status, 0, rD1.stdout + rD1.stderr);
    const stageInv = readFileSync(stageNpxLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(stageInv, [
      { cwd: "daemon", args: ["vitest", "run", "--maxWorkers=2", "--shard=1/2", "--exclude", "test/pure-unrelated.real.test.ts"] },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("r161-pin-3: selectGatePlan allowlist selects any unknown external import (direct, renamed, or 2-hops deep) while keeping allowlisted pure tests NOT RUN (RED at 57762ed978 and 4b3e5723b4)", () => {
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const nightly = [{ filename: "2026-12-18.md", content: `# Nightly\n\n- **Verdict: GREEN**\n- Started ${nowIso}, ended ${nowIso}, wall 10s (0 min)\n` }];
  const fileSources = new Map([
    ["packages/daemon/src/domain/changed.ts", "export function changedLeaf() { return 2; }\n"],
    ["packages/daemon/src/domain/pure.ts", 'import { join } from "node:path";\nexport function pureJoin(a: string, b: string) { return join(a, b); }\n'],
    ["packages/daemon/test/helpers/layer-b.ts", 'import { run as extRun } from "arbitrary-external-runner";\nexport const deepRun = () => extRun("node x.mjs");\n'],
    ["packages/daemon/test/helpers/layer-a.ts", 'import { deepRun } from "./layer-b.js";\nexport const callDeep = () => deepRun();\n'],
    ["packages/daemon/test/direct-unknown-ext.real.test.ts", 'import sh from "shelljs";\nsh.exec("node x.mjs");\n'],
    ["packages/daemon/test/comment-glob-unknown-ext.real.test.ts", '// Tests /api/files/* endpoints\nimport sh from "shelljs";\n/** helper doc */\nsh.exec("node x.mjs");\n'],
    ["packages/daemon/test/multiline-unknown-ext.real.test.ts", 'import {\n  default as shell,\n} from "shelljs";\nshell.exec("node x.mjs");\n'],
    ["packages/daemon/test/multiline-direct-control.real.test.ts", 'import {\n  changedLeaf,\n} from "../src/domain/changed.js";\nconsole.log(changedLeaf);\n'],
    ["packages/daemon/test/deep-unknown-ext.real.test.ts", 'import { callDeep } from "./helpers/layer-a.js";\ncallDeep();\n'],
    ["packages/daemon/test/node-module-ext.real.test.ts", 'import { createRequire } from "node:module";\nconsole.log(createRequire);\n'],
    ["packages/daemon/test/unresolved-local.real.test.ts", 'import { x } from "./missing-generated.js";\nconsole.log(x);\n'],
    ["packages/daemon/test/dyn-import.real.test.ts", 'export async function load(p: string) { return import(p); }\n'],
    ["packages/daemon/test/direct-control.real.test.ts", 'import { changedLeaf } from "../src/domain/changed.js";\nconsole.log(changedLeaf);\n'],
    [
      "packages/daemon/test/pure-allowlisted.real.test.ts",
      [
        'import { describe, it, expect } from "vitest";',
        'import assert from "node:assert/strict";',
        'import { fileURLToPath } from "node:url";',
        'import { pureJoin } from "../src/domain/pure.js";',
        'const m = /a/.exec("a");',
        'expect(pureJoin("a", "b")).toBe("a/b");',
        'assert.ok(m && fileURLToPath);',
      ].join("\n"),
    ],
  ]);
  /**
   * @param {string} fromFile
   * @param {string} spec
   */
  const resolveImport = (fromFile, spec) => {
    /** @type {Record<string, string>} */
    const table = {
      "packages/daemon/test/deep-unknown-ext.real.test.ts\0./helpers/layer-a.js": "packages/daemon/test/helpers/layer-a.ts",
      "packages/daemon/test/helpers/layer-a.ts\0./layer-b.js": "packages/daemon/test/helpers/layer-b.ts",
      "packages/daemon/test/direct-control.real.test.ts\0../src/domain/changed.js": "packages/daemon/src/domain/changed.ts",
      "packages/daemon/test/multiline-direct-control.real.test.ts\0../src/domain/changed.js": "packages/daemon/src/domain/changed.ts",
      "packages/daemon/test/pure-allowlisted.real.test.ts\0../src/domain/pure.js": "packages/daemon/src/domain/pure.ts",
    };
    return table[`${fromFile}\0${spec}`] ?? null;
  };
  const plan = selectGatePlan({
    baseRef: "a".repeat(40),
    headRef: "b".repeat(40),
    changedFiles: ["packages/daemon/src/domain/changed.ts"],
    diffText: "diff --git a/packages/daemon/src/domain/changed.ts b/packages/daemon/src/domain/changed.ts\n+export function changedLeaf() { return 2; }\n",
    packageTests: {
      daemon: [
        "packages/daemon/test/comment-glob-unknown-ext.real.test.ts",
        "packages/daemon/test/direct-unknown-ext.real.test.ts",
        "packages/daemon/test/multiline-unknown-ext.real.test.ts",
        "packages/daemon/test/multiline-direct-control.real.test.ts",
        "packages/daemon/test/deep-unknown-ext.real.test.ts",
        "packages/daemon/test/node-module-ext.real.test.ts",
        "packages/daemon/test/unresolved-local.real.test.ts",
        "packages/daemon/test/dyn-import.real.test.ts",
        "packages/daemon/test/direct-control.real.test.ts",
        "packages/daemon/test/pure-allowlisted.real.test.ts",
      ],
      cli: [],
      tui: [],
    },
    fileSources,
    resolveImport,
    nightlyEntries: nightly,
    nowMs: Date.now(),
  });
  assert.equal(plan.mode, "reach-only");
  assert.deepEqual(
    plan.packages.daemon.selectedSlow.map((s) => s.pkgRel),
    [
      "test/comment-glob-unknown-ext.real.test.ts",
      "test/deep-unknown-ext.real.test.ts",
      "test/direct-control.real.test.ts",
      "test/direct-unknown-ext.real.test.ts",
      "test/dyn-import.real.test.ts",
      "test/multiline-direct-control.real.test.ts",
      "test/multiline-unknown-ext.real.test.ts",
      "test/node-module-ext.real.test.ts",
      "test/unresolved-local.real.test.ts",
    ],
  );
  assert.deepEqual(
    plan.packages.daemon.excludedSlow.map((s) => s.pkgRel),
    ["test/pure-allowlisted.real.test.ts"],
  );
});
