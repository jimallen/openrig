// workspaces-w0jx7 (R173/R180 behavioural RED/GREEN pin):
// Drives selection ONLY through the public run-merge-gate.sh entrypoint and
// selectGatePlan() — zero imports of newly added internal helpers — so this file
// runs unmodified at aa9e7f26bc (RED on vi.importActual inside template literal
// ${...} interpolations and on unresolvable raw vi loader tokens) and GREEN at
// the R180 fail-closed fix.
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
const VITEST_BIN = join(REPO_ROOT, "node_modules", ".bin", "vitest");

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
function makeFixture(root, targetTestFile, targetTestSource) {
  const wt = join(root, "wt");
  const nightlyDir = join(root, "nightly");
  mkdirSync(join(wt, "packages", "daemon", "src", "domain"), { recursive: true });
  mkdirSync(join(wt, "packages", "daemon", "test"), { recursive: true });
  mkdirSync(join(wt, "packages", "cli", "test"), { recursive: true });
  mkdirSync(join(wt, "packages", "tui", "test"), { recursive: true });
  mkdirSync(nightlyDir, { recursive: true });

  writeFileSync(join(wt, ".gitignore"), "node_modules/\n.vitest/\n");
  writeFileSync(join(wt, "package.json"), JSON.stringify({ name: "fixture-r173", type: "module" }));
  writeFileSync(join(wt, "packages", "daemon", "src", "domain", "leaf.mjs"), "export default 1;\n");
  writeFileSync(join(wt, "packages", "daemon", "src", "domain", "pure-other.mjs"), "export function pureVal() { return 42; }\n");
  writeFileSync(join(wt, "packages", "daemon", "test", "alpha-census.test.ts"), "// census\n");
  writeFileSync(join(wt, "packages", "daemon", "test", targetTestFile), targetTestSource);
  writeFileSync(
    join(wt, "packages", "daemon", "test", "pure-unrelated.real.test.ts"),
    [
      'import { describe, it, expect, vi } from "vitest";',
      'import { pureVal } from "../src/domain/pure-other.mjs";',
      'describe("pure mock spy control", () => {',
      '  it("checks spy.mock.calls without loading changed modules", () => {',
      "    const spy = vi.fn(() => pureVal());",
      "    expect(spy()).toBe(42);",
      "    expect(spy.mock.calls).toHaveLength(1);",
      "  });",
      "});",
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

  const targetRel = join("packages", "daemon", "test", targetTestFile);
  const baseRun = spawnSync("node", [VITEST_BIN, "run", "--root", wt, targetRel], { encoding: "utf8" });
  assert.equal(baseRun.status, 0, `real vitest must pass at base:\n${baseRun.stdout}\n${baseRun.stderr}`);

  writeFileSync(join(wt, "packages", "daemon", "src", "domain", "leaf.mjs"), "export default 2;\n");
  execFileSync("git", ["add", "-A"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["commit", "-q", "-m", "change leaf"], { env: hermeticGitEnv(), cwd: wt });

  const headRun = spawnSync("node", [VITEST_BIN, "run", "--root", wt, targetRel], { encoding: "utf8" });
  assert.notEqual(headRun.status, 0, `real vitest must fail at head after leaf change:\n${headRun.stdout}\n${headRun.stderr}`);

  return { wt, nightlyDir, baseSha };
}

test("r173-pin-1: vi.importActual inside a template literal ${...} expression is SELECTED under default shell and staged graph gates while pure control stays NOT RUN (RED at aa9e7f26bc)", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-r173-p1-"));
  try {
    const templateTest = [
      'import { describe, it, expect, vi } from "vitest";',
      'describe("vi.importActual in template interpolation", () => {',
      '  it("loads changed leaf inside template expression", async () => {',
      '    const text = `leaf=${(await vi.importActual("../src/domain/leaf.mjs")).default}`;',
      '    expect(text).toBe("leaf=1");',
      "  });",
      "});",
      "",
    ].join("\n");
    const { wt, nightlyDir, baseSha } = makeFixture(root, "vi-template-load.real.test.ts", templateTest);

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
    assert.match(r.stdout, /SELECTED slow \[daemon\]: test\/vi-template-load\.real\.test\.ts/);
    assert.match(r.stdout, /NOT RUN \[daemon\]: test\/pure-unrelated\.real\.test\.ts/);
    assert.doesNotMatch(r.stdout, /NOT RUN \[daemon\]: test\/vi-template-load\.real\.test\.ts/);

    const daemonInv = readFileSync(npxLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.cwd === "daemon");
    assert.deepEqual(daemonInv, {
      cwd: "daemon",
      args: ["vitest", "run", "--maxWorkers=2", "--exclude", "test/pure-unrelated.real.test.ts"],
    });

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

test("r173-pin-2: unresolvable raw vi loader token (Reflect.get(vi, 'importActual')) fails closed and is SELECTED through default run-merge-gate.sh while pure control stays NOT RUN (RED at aa9e7f26bc)", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-r173-p2-"));
  try {
    const unresolvableTest = [
      'import { describe, it, expect, vi } from "vitest";',
      'describe("unresolvable vi loader token fail-closed", () => {',
      '  it("loads changed leaf via Reflect.get(vi, method)", async () => {',
      '    const method = "importActual";',
      '    const mod = await Reflect.get(vi, method)("../src/domain/leaf.mjs");',
      "    expect(mod.default).toBe(1);",
      "  });",
      "});",
      "",
    ].join("\n");
    const { wt, nightlyDir, baseSha } = makeFixture(root, "vi-unresolvable-token.real.test.ts", unresolvableTest);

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
    assert.match(r.stdout, /SELECTED slow \[daemon\]: test\/vi-unresolvable-token\.real\.test\.ts/);
    assert.match(r.stdout, /NOT RUN \[daemon\]: test\/pure-unrelated\.real\.test\.ts/);
    assert.doesNotMatch(r.stdout, /NOT RUN \[daemon\]: test\/vi-unresolvable-token\.real\.test\.ts/);

    const daemonInv = readFileSync(npxLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.cwd === "daemon");
    assert.deepEqual(daemonInv, {
      cwd: "daemon",
      args: ["vitest", "run", "--maxWorkers=2", "--exclude", "test/pure-unrelated.real.test.ts"],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("r173-pin-3: selectGatePlan resolves template-interpolated vi loaders (including nested templates) and fails closed on every unaccounted vi loader token while keeping unchanged pure template/spy controls NOT RUN (RED at aa9e7f26bc)", () => {
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const nightly = [{ filename: "2026-12-18.md", content: `# Nightly\n\n- **Verdict: GREEN**\n- Started ${nowIso}, ended ${nowIso}, wall 10s (0 min)\n` }];
  const fileSources = new Map([
    ["packages/daemon/src/domain/changed.ts", "export default 2;\n"],
    ["packages/daemon/src/domain/pure.ts", "export default 1;\n"],
    [
      "packages/daemon/test/vi-template-changed.real.test.ts",
      'import { vi } from "vitest";\nexport const s = `v=${(await vi.importActual("../src/domain/changed.js")).default}`;\n',
    ],
    [
      "packages/daemon/test/vi-nested-template-changed.real.test.ts",
      'import { vi } from "vitest";\nexport const s = `a ${`b ${(await vi.importActual("../src/domain/changed.js")).default}`}`;\n',
    ],
    [
      "packages/daemon/test/vi-template-dynamic.real.test.ts",
      'import { vi } from "vitest";\nexport const s = (p: string) => `v=${vi.importActual(p)}`;\n',
    ],
    [
      "packages/daemon/test/vi-unresolvable-getter-mock.real.test.ts",
      'import { vi } from "vitest";\nconst getVi = () => vi;\ngetVi().mock("../src/domain/pure.js", () => ({}));\n',
    ],
    [
      "packages/daemon/test/vi-unresolvable-regex-comment.real.test.ts",
      'import { vi } from "vitest";\nconst re = /\\/*/;\nexport const p = vi.importActual("../src/domain/pure.js");\n',
    ],
    [
      "packages/daemon/test/vi-unresolvable-raw-token.real.test.ts",
      'import { vi } from "vitest";\nconst k = "importActual";\nexport const p = Reflect.get(vi, k)("../src/domain/pure.js");\n',
    ],
    [
      "packages/daemon/test/vi-unresolvable-unused-destructured.real.test.ts",
      'import { vi } from "vitest";\nconst { doMock: dm } = vi;\nexport const refs = [dm];\n',
    ],
    [
      "packages/daemon/test/pure-template-unchanged.real.test.ts",
      'import { vi } from "vitest";\nexport const s = `don\'t ${(await vi.importActual("../src/domain/pure.js")).default} it\'s ${(await vi.importActual("../src/domain/pure.js")).default}`;\n',
    ],
    [
      "packages/daemon/test/pure-vi-spy.real.test.ts",
      'import { vi, expect } from "vitest";\nimport pureVal from "../src/domain/pure.js";\nconst spy = vi.fn(() => pureVal);\nexpect(spy.mock.calls).toHaveLength(0);\n',
    ],
  ]);
  /**
   * @param {string} _fromFile
   * @param {string} spec
   */
  const resolveImport = (_fromFile, spec) => {
    if (spec === "../src/domain/changed.js") return "packages/daemon/src/domain/changed.ts";
    if (spec === "../src/domain/pure.js") return "packages/daemon/src/domain/pure.ts";
    return null;
  };
  const expectedSelected = [
    "packages/daemon/test/vi-nested-template-changed.real.test.ts",
    "packages/daemon/test/vi-template-changed.real.test.ts",
    "packages/daemon/test/vi-template-dynamic.real.test.ts",
    "packages/daemon/test/vi-unresolvable-getter-mock.real.test.ts",
    "packages/daemon/test/vi-unresolvable-raw-token.real.test.ts",
    "packages/daemon/test/vi-unresolvable-regex-comment.real.test.ts",
    "packages/daemon/test/vi-unresolvable-unused-destructured.real.test.ts",
  ];
  const expectedExcluded = [
    "packages/daemon/test/pure-template-unchanged.real.test.ts",
    "packages/daemon/test/pure-vi-spy.real.test.ts",
  ];
  const plan = selectGatePlan({
    baseRef: "a".repeat(40),
    headRef: "b".repeat(40),
    changedFiles: ["packages/daemon/src/domain/changed.ts"],
    diffText: "diff --git a/packages/daemon/src/domain/changed.ts b/packages/daemon/src/domain/changed.ts\n-export default 1;\n+export default 2;\n",
    packageTests: {
      daemon: [...expectedSelected, ...expectedExcluded],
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
    expectedSelected.map((p) => p.slice("packages/daemon/".length)),
  );
  assert.deepEqual(
    plan.packages.daemon.excludedSlow.map((s) => s.pkgRel),
    expectedExcluded.map((p) => p.slice("packages/daemon/".length)),
  );
});
