// workspaces-w0jx7 (R168 behavioural RED/GREEN pin):
// Drives selection ONLY through the public run-merge-gate.sh entrypoint and
// selectGatePlan() — zero imports of newly added internal helpers — so this file
// runs unmodified at ddd1ae95a5 (RED on node:fs + eval, node:fs read, and
// bare/indirect eval/Function) and GREEN at the R169 fix.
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
 * @param {string} targetTestFile
 * @param {string} targetTestSource
 */
function makeFsFixture(root, targetTestFile, targetTestSource) {
  const wt = join(root, "wt");
  const nightlyDir = join(root, "nightly");
  mkdirSync(join(wt, "packages", "daemon", "src", "domain"), { recursive: true });
  mkdirSync(join(wt, "packages", "daemon", "test"), { recursive: true });
  mkdirSync(join(wt, "packages", "cli", "test"), { recursive: true });
  mkdirSync(join(wt, "packages", "tui", "test"), { recursive: true });
  mkdirSync(nightlyDir, { recursive: true });

  writeFileSync(join(wt, "package.json"), JSON.stringify({ name: "fixture-r168", type: "module" }));
  writeFileSync(join(wt, "packages", "daemon", "src", "domain", "runtime-leaf.js"), "(() => 1)\n");
  writeFileSync(join(wt, "packages", "daemon", "src", "domain", "direct-leaf.mjs"), "export function directVal() { return 1; }\n");
  writeFileSync(join(wt, "packages", "daemon", "src", "domain", "pure-other.mjs"), "export function pureVal() { return 42; }\n");
  writeFileSync(join(wt, "packages", "daemon", "test", "alpha-census.test.ts"), "// census\n");
  // Direct-import control (reaches changed runtime-leaf.js / direct-leaf.mjs statically)
  writeFileSync(
    join(wt, "packages", "daemon", "test", "direct.real.test.ts"),
    'import { directVal } from "../src/domain/direct-leaf.mjs";\nconsole.log(directVal());\n',
  );
  // Target test under investigation
  writeFileSync(join(wt, "packages", "daemon", "test", targetTestFile), targetTestSource);
  // Pure no-I/O unrelated slow control (MUST stay NOT RUN)
  writeFileSync(
    join(wt, "packages", "daemon", "test", "pure-unrelated.real.test.ts"),
    [
      'import assert from "node:assert/strict";',
      'import { join } from "node:path";',
      'import { pureVal } from "../src/domain/pure-other.mjs";',
      'assert.equal(pureVal(), 42);',
      'assert.equal(join("a", "b"), "a/b");',
      "",
    ].join("\n"),
  );

  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  writeFileSync(
    join(nightlyDir, "2026-12-18.md"),
    `# Nightly full gate, 2026-12-18\n\n- **Verdict: GREEN**\n- release-7: \`99dd37c4428a86315c57983937d5787654ae3b45\`\n- Started ${nowIso}, ended ${nowIso}, wall 10s (0 min)\n`,
  );

  execFileSync("git", ["init", "-q"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["config", "user.email", "test@example.com"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["config", "user.name", "Test"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["add", "-A"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["commit", "-q", "-m", "base"], { env: hermeticGitEnv(), cwd: wt });
  const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { env: hermeticGitEnv(), cwd: wt, encoding: "utf8" }).trim();

  const targetPath = join(wt, "packages", "daemon", "test", targetTestFile);
  const baseRun = spawnSync(process.execPath, [targetPath], { encoding: "utf8" });
  assert.equal(baseRun.status, 0, baseRun.stdout + baseRun.stderr);
  assert.match(baseRun.stdout, /pass 1/);

  // Edit changed leaf at head so target test fails 1/1
  writeFileSync(join(wt, "packages", "daemon", "src", "domain", "runtime-leaf.js"), "(() => 2)\n");
  writeFileSync(join(wt, "packages", "daemon", "src", "domain", "direct-leaf.mjs"), "export function directVal() { return 2; }\n");
  execFileSync("git", ["add", "-A"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["commit", "-q", "-m", "change leaf"], { env: hermeticGitEnv(), cwd: wt });

  const headRun = spawnSync(process.execPath, [targetPath], { encoding: "utf8" });
  assert.notEqual(headRun.status, 0, `${targetTestFile} must fail at head after leaf change`);
  assert.match(headRun.stdout, /fail 1/);

  return { wt, nightlyDir, baseSha };
}

test("r168-pin-1: node:fs + eval of a changed source file is SELECTED under default shell and staged graph gates while pure no-I/O stays NOT RUN (RED at ddd1ae95a5)", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-r168-p1-"));
  try {
    const fsEvalTest = [
      'import assert from "node:assert/strict";',
      'import { readFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'import test from "node:test";',
      'test("reads and evals changed leaf", () => {',
      '  const src = readFileSync(join(import.meta.dirname, "..", "src", "domain", "runtime-leaf.js"), "utf8");',
      "  const fn = eval(src);",
      "  assert.equal(fn(), 1);",
      "});",
      "",
    ].join("\n");
    const { wt, nightlyDir, baseSha } = makeFsFixture(root, "fs-eval.real.test.ts", fsEvalTest);

    // 1. Default run-merge-gate.sh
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
    assert.match(r.stdout, /SELECTED slow \[daemon\]: test\/fs-eval\.real\.test\.ts/);
    assert.match(r.stdout, /NOT RUN \[daemon\]: test\/pure-unrelated\.real\.test\.ts/);
    assert.doesNotMatch(r.stdout, /NOT RUN \[daemon\]: test\/fs-eval\.real\.test\.ts/);

    const daemonInv = readFileSync(npxLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.cwd === "daemon");
    assert.deepEqual(daemonInv, {
      cwd: "daemon",
      args: ["vitest", "run", "--maxWorkers=2", "--exclude", "test/pure-unrelated.real.test.ts"],
    });

    // 2. Staged graph path (--stage select + --stage suite-daemon-1)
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

test("r168-pin-2: node:fs source-text read without eval is also SELECTED while pure no-I/O stays NOT RUN (RED at ddd1ae95a5)", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-r168-p2-"));
  try {
    const fsReadOnlyTest = [
      'import assert from "node:assert/strict";',
      'import { readFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'import test from "node:test";',
      'test("reads changed leaf text directly", () => {',
      '  const text = readFileSync(join(import.meta.dirname, "..", "src", "domain", "runtime-leaf.js"), "utf8").trim();',
      '  assert.equal(text, "(() => 1)");',
      "});",
      "",
    ].join("\n");
    const { wt, nightlyDir, baseSha } = makeFsFixture(root, "fs-read.real.test.ts", fsReadOnlyTest);

    const npxLog = join(root, "npx-fs.jsonl");
    const npxBin = makeStubNpxBin(join(root, "bin-fs"), npxLog);
    const r = spawnSync(
      "bash",
      [GATE_SCRIPT, "--worktree", wt, "--log-dir", join(root, "logs-fs"), "--workers", "2", "--base", baseSha, "--nightly-dir", nightlyDir],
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
    assert.match(r.stdout, /SELECTED slow \[daemon\]: test\/fs-read\.real\.test\.ts/);
    assert.match(r.stdout, /NOT RUN \[daemon\]: test\/pure-unrelated\.real\.test\.ts/);
    const daemonInv = readFileSync(npxLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.cwd === "daemon");
    assert.deepEqual(daemonInv, {
      cwd: "daemon",
      args: ["vitest", "run", "--maxWorkers=2", "--exclude", "test/pure-unrelated.real.test.ts"],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("r168-pin-3: selectGatePlan excludes I/O built-ins and detects eval, indirect eval, bare/new Function, and non-literal import/require (RED at ddd1ae95a5)", () => {
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const nightly = [{ filename: "2026-12-18.md", content: `# Nightly\n\n- **Verdict: GREEN**\n- Started ${nowIso}, ended ${nowIso}, wall 10s (0 min)\n` }];
  const fileSources = new Map([
    ["packages/daemon/src/domain/changed.ts", "export function changedLeaf() { return 2; }\n"],
    ["packages/daemon/src/domain/pure.ts", 'import { join } from "node:path";\nexport function pureJoin(a: string, b: string) { return join(a, b); }\n'],
    ["packages/daemon/test/io-fs.real.test.ts", 'import { readFileSync } from "node:fs";\nconsole.log(readFileSync);\n'],
    ["packages/daemon/test/io-fs-promises.real.test.ts", 'import { readFile } from "node:fs/promises";\nconsole.log(readFile);\n'],
    ["packages/daemon/test/io-net.real.test.ts", 'import net from "node:net";\nconsole.log(net);\n'],
    ["packages/daemon/test/io-http.real.test.ts", 'import http from "node:http";\nconsole.log(http);\n'],
    ["packages/daemon/test/io-https.real.test.ts", 'import https from "node:https";\nconsole.log(https);\n'],
    ["packages/daemon/test/io-dgram.real.test.ts", 'import dgram from "node:dgram";\nconsole.log(dgram);\n'],
    ["packages/daemon/test/io-inspector.real.test.ts", 'import inspector from "node:inspector";\nconsole.log(inspector);\n'],
    ["packages/daemon/test/io-process.real.test.ts", 'import proc from "node:process";\nconsole.log(proc);\n'],
    ["packages/daemon/test/direct-eval.real.test.ts", 'const out = eval("1 + 1");\nconsole.log(out);\n'],
    ["packages/daemon/test/indirect-eval.real.test.ts", 'const out = (0, eval)("1 + 1");\nconsole.log(out);\n'],
    ["packages/daemon/test/global-eval.real.test.ts", 'const out = globalThis.eval("1 + 1");\nconsole.log(out);\n'],
    ["packages/daemon/test/bracket-eval.real.test.ts", 'const out = globalThis["eval"]("1 + 1");\nconsole.log(out);\n'],
    ["packages/daemon/test/bare-function.real.test.ts", 'const fn = Function("return 1");\nconsole.log(fn());\n'],
    ["packages/daemon/test/new-function.real.test.ts", 'const fn = new Function("return 1");\nconsole.log(fn());\n'],
    ["packages/daemon/test/ctor-function.real.test.ts", 'const fn = (() => {}).constructor("return 1");\nconsole.log(fn());\n'],
    ["packages/daemon/test/dyn-import.real.test.ts", 'export async function load(p: string) { return import(p); }\n'],
    ["packages/daemon/test/dyn-require.real.test.ts", 'export function load(p: string) { return require(p); }\n'],
    [
      "packages/daemon/test/pure-no-io.real.test.ts",
      [
        'import { describe, it, expect } from "vitest";',
        'import assert from "node:assert/strict";',
        'import { createHash } from "node:crypto";',
        'import { join } from "node:path";',
        'import { fileURLToPath } from "node:url";',
        'import { pureJoin } from "../src/domain/pure.js";',
        'const m = /a/.exec("a");',
        'const evaluate = (n: number) => n + 1;',
        'expect(pureJoin("a", "b")).toBe(join("a", "b"));',
        'assert.ok(m && createHash && fileURLToPath && evaluate(1) === 2);',
      ].join("\n"),
    ],
  ]);
  /**
   * @param {string} fromFile
   * @param {string} spec
   */
  const resolveImport = (fromFile, spec) => {
    if (fromFile === "packages/daemon/test/pure-no-io.real.test.ts" && spec === "../src/domain/pure.js") {
      return "packages/daemon/src/domain/pure.ts";
    }
    return null;
  };
  const allDynamic = [
    "packages/daemon/test/bare-function.real.test.ts",
    "packages/daemon/test/bracket-eval.real.test.ts",
    "packages/daemon/test/ctor-function.real.test.ts",
    "packages/daemon/test/direct-eval.real.test.ts",
    "packages/daemon/test/dyn-import.real.test.ts",
    "packages/daemon/test/dyn-require.real.test.ts",
    "packages/daemon/test/global-eval.real.test.ts",
    "packages/daemon/test/indirect-eval.real.test.ts",
    "packages/daemon/test/io-dgram.real.test.ts",
    "packages/daemon/test/io-fs-promises.real.test.ts",
    "packages/daemon/test/io-fs.real.test.ts",
    "packages/daemon/test/io-http.real.test.ts",
    "packages/daemon/test/io-https.real.test.ts",
    "packages/daemon/test/io-inspector.real.test.ts",
    "packages/daemon/test/io-net.real.test.ts",
    "packages/daemon/test/io-process.real.test.ts",
    "packages/daemon/test/new-function.real.test.ts",
  ];
  const plan = selectGatePlan({
    baseRef: "a".repeat(40),
    headRef: "b".repeat(40),
    changedFiles: ["packages/daemon/src/domain/changed.ts"],
    diffText: "diff --git a/packages/daemon/src/domain/changed.ts b/packages/daemon/src/domain/changed.ts\n+export function changedLeaf() { return 2; }\n",
    packageTests: {
      daemon: [...allDynamic, "packages/daemon/test/pure-no-io.real.test.ts"],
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
    allDynamic.map((p) => p.slice("packages/daemon/".length)),
  );
  assert.deepEqual(
    plan.packages.daemon.excludedSlow.map((s) => s.pkgRel),
    ["test/pure-no-io.real.test.ts"],
  );
});
