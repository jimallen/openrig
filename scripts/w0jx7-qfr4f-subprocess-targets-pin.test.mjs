// workspaces-qfr4f (behavioural RED/GREEN pin):
// Drives selection ONLY through the public run-merge-gate.sh entrypoint and
// selectGatePlan() — zero imports of newly added internal helpers — so this file
// runs unmodified at 814b7b1704 (RED: declared @gate-subprocess-targets are ignored,
// forcing unrelated declared subprocess tests to RUN and failing to resolve declared
// targets into the reach graph) and GREEN at the qfr4f fix.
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
 * @param {string} changeFile
 * @param {string} changeBody
 * @param {{ verifyRealVitestTest?: string | null }} [options]
 */
function makeSubprocessFixture(root, changeFile, changeBody, { verifyRealVitestTest = null } = {}) {
  const wt = join(root, "wt");
  const nightlyDir = join(root, "nightly");
  mkdirSync(join(wt, "packages", "daemon", "src", "domain"), { recursive: true });
  mkdirSync(join(wt, "packages", "daemon", "test"), { recursive: true });
  mkdirSync(join(wt, "packages", "cli", "test"), { recursive: true });
  mkdirSync(join(wt, "packages", "tui", "test"), { recursive: true });
  mkdirSync(nightlyDir, { recursive: true });

  writeFileSync(join(wt, ".gitignore"), "node_modules/\n.vitest/\n");
  writeFileSync(join(wt, "package.json"), JSON.stringify({ name: "fixture-qfr4f", type: "module" }));
  writeFileSync(join(wt, "packages", "daemon", "src", "domain", "sub-leaf.mjs"), "export default 1;\n");
  writeFileSync(
    join(wt, "packages", "daemon", "src", "domain", "sub-entry.mjs"),
    'import leaf from "./sub-leaf.mjs";\nconsole.log(String(leaf));\n',
  );
  writeFileSync(join(wt, "packages", "daemon", "src", "domain", "other-leaf.mjs"), "export default 10;\n");
  writeFileSync(join(wt, "packages", "daemon", "test", "alpha-census.test.ts"), "// census\n");

  // 1. Declared subprocess test targeting sub-entry.mjs (which imports sub-leaf.mjs)
  writeFileSync(
    join(wt, "packages", "daemon", "test", "sub-declared.real.test.ts"),
    [
      "// @gate-subprocess-targets: packages/daemon/src/domain/sub-entry.mjs",
      'import { execFileSync } from "node:child_process";',
      'import { resolve } from "node:path";',
      'import { describe, expect, it } from "vitest";',
      'describe("declared subprocess target", () => {',
      '  it("executes sub-entry.mjs in a node subprocess", () => {',
      '    const entry = resolve(import.meta.dirname, "../src/domain/sub-entry.mjs");',
      '    const out = execFileSync(process.execPath, [entry], { encoding: "utf8" }).trim();',
      '    expect(out).toBe("1");',
      "  });",
      "});",
      "",
    ].join("\n"),
  );

  // 2. Declared external-only subprocess test (`none`) that spawns `node -e` + reads fs
  writeFileSync(
    join(wt, "packages", "daemon", "test", "ext-only-declared.real.test.ts"),
    [
      "// @gate-subprocess-targets: none",
      'import { execFileSync } from "node:child_process";',
      'import { existsSync } from "node:fs";',
      'import { describe, expect, it } from "vitest";',
      'describe("external-only subprocess test", () => {',
      '  it("runs node without loading repo files", () => {',
      '    const out = execFileSync("node", ["-e", "console.log(7)"], { encoding: "utf8" }).trim();',
      '    expect(out).toBe("7");',
      '    expect(existsSync(import.meta.dirname)).toBe(true);',
      "  });",
      "});",
      "",
    ].join("\n"),
  );

  // 3. Undeclared subprocess test (MUST always fail closed and RUN)
  writeFileSync(
    join(wt, "packages", "daemon", "test", "undeclared-sub.real.test.ts"),
    [
      'import { execFileSync } from "node:child_process";',
      'import { describe, expect, it } from "vitest";',
      'describe("undeclared subprocess test", () => {',
      '  it("runs without a declaration", () => {',
      '    const out = execFileSync("node", ["-e", "console.log(9)"], { encoding: "utf8" }).trim();',
      '    expect(out).toBe("9");',
      "  });",
      "});",
      "",
    ].join("\n"),
  );

  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  writeFileSync(
    join(nightlyDir, "2026-12-18.md"),
    `# Nightly full gate, 2026-12-18\n\n- **Verdict: GREEN**\n- release-7: \`814b7b1704fd0972781fefcdd55bb07117d2a7d8\`\n- Started ${nowIso}, ended ${nowIso}, wall 10s (0 min)\n`,
  );

  execFileSync("git", ["init", "-q"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["config", "user.email", "test@example.com"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["config", "user.name", "Test"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["add", "-A"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["commit", "-q", "-m", "base"], { env: hermeticGitEnv(), cwd: wt });
  const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { env: hermeticGitEnv(), cwd: wt, encoding: "utf8" }).trim();

  if (verifyRealVitestTest) {
    const baseRun = spawnSync("node", [VITEST_BIN, "run", "--root", wt, verifyRealVitestTest], { encoding: "utf8" });
    assert.equal(baseRun.status, 0, `real vitest must pass at base:\n${baseRun.stdout}\n${baseRun.stderr}`);
  }

  writeFileSync(join(wt, changeFile), changeBody);
  execFileSync("git", ["add", "-A"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["commit", "-q", "-m", "change target"], { env: hermeticGitEnv(), cwd: wt });

  if (verifyRealVitestTest) {
    const headRun = spawnSync("node", [VITEST_BIN, "run", "--root", wt, verifyRealVitestTest], { encoding: "utf8" });
    assert.notEqual(headRun.status, 0, `real vitest must fail at head:\n${headRun.stdout}\n${headRun.stderr}`);
  }

  return { wt, nightlyDir, baseSha };
}

test("qfr4f-pin-1: declared subprocess slow tests are SKIPPED on an unrelated diff under default shell and staged graph gates while undeclared subprocess test still RUNS (RED at 814b7b1704)", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-qfr4f-p1-"));
  try {
    const { wt, nightlyDir, baseSha } = makeSubprocessFixture(
      root,
      "packages/daemon/src/domain/other-leaf.mjs",
      "export default 20;\n",
    );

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
    assert.match(r.stdout, /NOT RUN \[daemon\]: test\/sub-declared\.real\.test\.ts/);
    assert.match(r.stdout, /NOT RUN \[daemon\]: test\/ext-only-declared\.real\.test\.ts/);
    assert.match(r.stdout, /SELECTED slow \[daemon\]: test\/undeclared-sub\.real\.test\.ts/);

    const daemonInv = readFileSync(npxLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.cwd === "daemon");
    assert.deepEqual(daemonInv, {
      cwd: "daemon",
      args: [
        "vitest",
        "run",
        "--maxWorkers=2",
        "--exclude",
        "test/ext-only-declared.real.test.ts",
        "--exclude",
        "test/sub-declared.real.test.ts",
      ],
    });

    // Staged graph path parity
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
      {
        cwd: "daemon",
        args: [
          "vitest",
          "run",
          "--maxWorkers=2",
          "--shard=1/2",
          "--exclude",
          "test/ext-only-declared.real.test.ts",
          "--exclude",
          "test/sub-declared.real.test.ts",
        ],
      },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("qfr4f-pin-2: a declared subprocess test reaching a changed transitive leaf is SELECTED by declared target while unrelated declared test stays NOT RUN (RED at 814b7b1704)", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-qfr4f-p2-"));
  try {
    const { wt, nightlyDir, baseSha } = makeSubprocessFixture(
      root,
      "packages/daemon/src/domain/sub-leaf.mjs",
      "export default 2;\n",
      { verifyRealVitestTest: "packages/daemon/test/sub-declared.real.test.ts" },
    );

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
    assert.match(r.stdout, /SELECTED slow \[daemon\]: test\/sub-declared\.real\.test\.ts \(import-graph:.*sub-leaf\.mjs/);
    assert.match(r.stdout, /NOT RUN \[daemon\]: test\/ext-only-declared\.real\.test\.ts/);
    assert.match(r.stdout, /SELECTED slow \[daemon\]: test\/undeclared-sub\.real\.test\.ts \(uncertain-dynamic-reach:/);

    const daemonInv = readFileSync(npxLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.cwd === "daemon");
    assert.deepEqual(daemonInv, {
      cwd: "daemon",
      args: ["vitest", "run", "--maxWorkers=2", "--exclude", "test/ext-only-declared.real.test.ts"],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("qfr4f-pin-3: selectGatePlan resolves declared subprocess targets into import graph, skips non-reaching declared tests, and fails closed on missing/unresolved/malformed declarations or hard dynamic code loads (RED at 814b7b1704)", () => {
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const nightly = [{ filename: "2026-12-18.md", content: `# Nightly\n\n- **Verdict: GREEN**\n- Started ${nowIso}, ended ${nowIso}, wall 10s (0 min)\n` }];
  const fileSources = new Map([
    ["packages/daemon/src/domain/changed.ts", "export default 2;\n"],
    ["packages/daemon/src/domain/entry-reaches.ts", 'import v from "./changed.js";\nexport const out = v;\n'],
    ["packages/daemon/src/domain/entry-pure.ts", "export const ok = 1;\n"],
    [
      "packages/daemon/test/declared-reaches-direct.real.test.ts",
      '// @gate-subprocess-targets: packages/daemon/src/domain/changed.ts\nimport { spawnSync } from "node:child_process";\nspawnSync("node", ["-v"]);\n',
    ],
    [
      "packages/daemon/test/declared-reaches-transitive.real.test.ts",
      '// @gate-subprocess-targets: packages/daemon/src/domain/entry-reaches.ts\nimport { spawnSync } from "node:child_process";\nspawnSync("node", ["-v"]);\n',
    ],
    [
      "packages/daemon/test/declared-pure-target.real.test.ts",
      '// @gate-subprocess-targets: packages/daemon/src/domain/entry-pure.ts\nimport { spawnSync } from "node:child_process";\nimport { readFileSync } from "node:fs";\nspawnSync("node", ["-v"]);\nvoid readFileSync;\n',
    ],
    [
      "packages/daemon/test/declared-none-pure.real.test.ts",
      '// @gate-subprocess-targets: none\nimport { spawnSync } from "node:child_process";\nimport entry from "../src/domain/entry-pure.js";\nspawnSync("tmux", ["-V"]);\nvoid entry;\n',
    ],
    [
      "packages/daemon/test/declared-none-reaches-static.real.test.ts",
      '// @gate-subprocess-targets: none\nimport { spawnSync } from "node:child_process";\nimport v from "../src/domain/changed.js";\nspawnSync("tmux", ["-V"]);\nvoid v;\n',
    ],
    [
      "packages/daemon/test/missing-decl.real.test.ts",
      'import { spawnSync } from "node:child_process";\nspawnSync("node", ["-v"]);\n',
    ],
    [
      "packages/daemon/test/unresolved-decl.real.test.ts",
      '// @gate-subprocess-targets: packages/daemon/src/domain/does-not-exist.ts\nimport { spawnSync } from "node:child_process";\nspawnSync("node", ["-v"]);\n',
    ],
    [
      "packages/daemon/test/malformed-empty-decl.real.test.ts",
      '// @gate-subprocess-targets:\nimport { spawnSync } from "node:child_process";\nspawnSync("node", ["-v"]);\n',
    ],
    [
      "packages/daemon/test/malformed-mixed-none.real.test.ts",
      '// @gate-subprocess-targets: none, packages/daemon/src/domain/entry-pure.ts\nimport { spawnSync } from "node:child_process";\nspawnSync("node", ["-v"]);\n',
    ],
    [
      "packages/daemon/test/malformed-traversal.real.test.ts",
      '// @gate-subprocess-targets: ../secret.ts\nimport { spawnSync } from "node:child_process";\nspawnSync("node", ["-v"]);\n',
    ],
    [
      "packages/daemon/test/declared-but-uses-eval.real.test.ts",
      '// @gate-subprocess-targets: none\nimport { spawnSync } from "node:child_process";\nspawnSync("node", ["-v"]);\neval("1+1");\n',
    ],
    [
      "packages/daemon/test/declared-but-uses-vi-dynamic.real.test.ts",
      '// @gate-subprocess-targets: none\nimport { vi } from "vitest";\nexport const load = (p: string) => vi.importActual(p);\n',
    ],
    [
      "packages/daemon/test/declared-but-unresolved-import.real.test.ts",
      '// @gate-subprocess-targets: none\nimport { x } from "./missing-helper.js";\nvoid x;\n',
    ],
  ]);
  /**
   * @param {string} fromFile
   * @param {string} spec
   */
  const resolveImport = (fromFile, spec) => {
    if (fromFile === "packages/daemon/src/domain/entry-reaches.ts" && spec === "./changed.js") {
      return "packages/daemon/src/domain/changed.ts";
    }
    if (spec === "../src/domain/entry-pure.js") return "packages/daemon/src/domain/entry-pure.ts";
    if (spec === "../src/domain/changed.js") return "packages/daemon/src/domain/changed.ts";
    return null;
  };
  const expectedSelected = [
    "packages/daemon/test/declared-but-unresolved-import.real.test.ts",
    "packages/daemon/test/declared-but-uses-eval.real.test.ts",
    "packages/daemon/test/declared-but-uses-vi-dynamic.real.test.ts",
    "packages/daemon/test/declared-none-reaches-static.real.test.ts",
    "packages/daemon/test/declared-reaches-direct.real.test.ts",
    "packages/daemon/test/declared-reaches-transitive.real.test.ts",
    "packages/daemon/test/malformed-empty-decl.real.test.ts",
    "packages/daemon/test/malformed-mixed-none.real.test.ts",
    "packages/daemon/test/malformed-traversal.real.test.ts",
    "packages/daemon/test/missing-decl.real.test.ts",
    "packages/daemon/test/unresolved-decl.real.test.ts",
  ];
  const expectedExcluded = [
    "packages/daemon/test/declared-none-pure.real.test.ts",
    "packages/daemon/test/declared-pure-target.real.test.ts",
  ];
  const plan = selectGatePlan({
    baseRef: "a".repeat(40),
    headRef: "b".repeat(40),
    changedFiles: ["packages/daemon/src/domain/changed.ts"],
    diffText: "diff --git a/packages/daemon/src/domain/changed.ts b/packages/daemon/src/domain/changed.ts\n-export default 1;\n+export default 2;\n",
    packageTests: { daemon: [...expectedSelected, ...expectedExcluded], cli: [], tui: [] },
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
  // Specifically verify declared-reaches-direct & transitive were selected via import-graph (NOT uncertain-dynamic-reach),
  // and malformed declarations fail closed specifically with invalid-subprocess-declaration.
  const direct = plan.packages.daemon.selectedSlow.find((s) => s.pkgRel === "test/declared-reaches-direct.real.test.ts");
  const trans = plan.packages.daemon.selectedSlow.find((s) => s.pkgRel === "test/declared-reaches-transitive.real.test.ts");
  const malformedEmpty = plan.packages.daemon.selectedSlow.find((s) => s.pkgRel === "test/malformed-empty-decl.real.test.ts");
  assert.match(direct?.reason ?? "", /^import-graph:/);
  assert.match(trans?.reason ?? "", /^import-graph:/);
  assert.match(malformedEmpty?.reason ?? "", /invalid-subprocess-declaration:/);
});

test("qfr4f-pin-4: selectGatePlan rejects wrong none, omitted helper target, missing path, and underivable dynamic shell spawns (R187)", () => {
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const nightly = [{ filename: "2026-12-18.md", content: `# Nightly\n\n- **Verdict: GREEN**\n- Started ${nowIso}, ended ${nowIso}, wall 10s (0 min)\n` }];
  const fileSources = new Map([
    ["packages/daemon/src/domain/unrelated.ts", "export const u = 2;\n"],
    ["packages/daemon/assets/relay.cjs", "console.log('relay');\n"],
    ["packages/daemon/src/adapters/runner.ts", "export const r = 1;\n"],
    ["packages/cli/src/commands/whoami.ts", "export const who = 1;\n"],
    [
      "packages/daemon/test/helpers/shared-harness.ts",
      [
        'import { dirname, resolve } from "node:path";',
        'import { fileURLToPath } from "node:url";',
        "const here = dirname(fileURLToPath(import.meta.url));",
        'export const RELAY = resolve(here, "../../assets/relay.cjs");',
        'export const RUNNER = resolve(here, "../../src/adapters/runner.ts");',
        "",
      ].join("\n"),
    ],
    // Mutant 1: wrong `none` on a file that bundles/resolves whoami.ts
    [
      "packages/cli/test/wrong-none.real.test.ts",
      [
        "// @gate-subprocess-targets: none",
        'import { dirname, resolve } from "node:path";',
        'import { fileURLToPath } from "node:url";',
        "const HERE = dirname(fileURLToPath(import.meta.url));",
        'const entry = resolve(HERE, "../src/commands/whoami.ts");',
        "void entry;",
        "",
      ].join("\n"),
    ],
    // Mutant 2: omitted target (`relay.cjs` via helper) while declaring `runner.ts`
    [
      "packages/daemon/test/omitted-helper-target.real.test.ts",
      [
        "// @gate-subprocess-targets: packages/daemon/src/adapters/runner.ts",
        'import { spawnSync } from "node:child_process";',
        'import { RELAY } from "./helpers/shared-harness.js";',
        "spawnSync(process.execPath, [RELAY]);",
        "",
      ].join("\n"),
    ],
    // Mutant 3: missing/nonexistent path
    [
      "packages/cli/test/missing-path.real.test.ts",
      [
        "// @gate-subprocess-targets: packages/cli/src/commands/does-not-exist.ts",
        'import { spawnSync } from "node:child_process";',
        'spawnSync("node", ["-v"]);',
        "",
      ].join("\n"),
    ],
    // Mutant 4: underivable dynamic `sh -c <cmd>` with skip declaration MUST fail closed
    [
      "packages/daemon/test/underivable-sh.real.test.ts",
      [
        "// @gate-subprocess-targets: none",
        'import { execFile } from "node:child_process";',
        'export const run = (cmd: string) => execFile("/bin/sh", ["-c", cmd]);',
        "",
      ].join("\n"),
    ],
    // Control: complete declaration covering BOTH helper targets skips cleanly on unrelated diff
    [
      "packages/daemon/test/complete-helper-targets.real.test.ts",
      [
        "// @gate-subprocess-targets: packages/daemon/assets/relay.cjs, packages/daemon/src/adapters/runner.ts",
        'import { spawnSync } from "node:child_process";',
        'import { RELAY } from "./helpers/shared-harness.js";',
        "spawnSync(process.execPath, [RELAY]);",
        "",
      ].join("\n"),
    ],
  ]);
  /**
   * @param {string} _fromFile
   * @param {string} spec
   */
  const resolveImport = (_fromFile, spec) => {
    if (spec === "./helpers/shared-harness.js") return "packages/daemon/test/helpers/shared-harness.ts";
    if (fileSources.has(spec)) return spec;
    return null;
  };
  const plan = selectGatePlan({
    baseRef: "a".repeat(40),
    headRef: "b".repeat(40),
    changedFiles: ["packages/daemon/src/domain/unrelated.ts"],
    diffText: "diff --git a/packages/daemon/src/domain/unrelated.ts b/packages/daemon/src/domain/unrelated.ts\n+export const u = 2;\n",
    packageTests: {
      daemon: [
        "packages/daemon/test/complete-helper-targets.real.test.ts",
        "packages/daemon/test/omitted-helper-target.real.test.ts",
        "packages/daemon/test/underivable-sh.real.test.ts",
      ],
      cli: [
        "packages/cli/test/missing-path.real.test.ts",
        "packages/cli/test/wrong-none.real.test.ts",
      ],
      tui: [],
    },
    fileSources,
    resolveImport,
    nightlyEntries: nightly,
    nowMs: Date.now(),
  });
  assert.equal(plan.mode, "reach-only");
  assert.deepEqual(
    plan.packages.daemon.excludedSlow.map((s) => s.pkgRel),
    ["test/complete-helper-targets.real.test.ts"],
  );
  const omitted = plan.packages.daemon.selectedSlow.find((s) => s.pkgRel === "test/omitted-helper-target.real.test.ts");
  const underiv = plan.packages.daemon.selectedSlow.find((s) => s.pkgRel === "test/underivable-sh.real.test.ts");
  const wrongNone = plan.packages.cli.selectedSlow.find((s) => s.pkgRel === "test/wrong-none.real.test.ts");
  const missingPath = plan.packages.cli.selectedSlow.find((s) => s.pkgRel === "test/missing-path.real.test.ts");
  assert.match(omitted?.reason ?? "", /incomplete-subprocess-declaration:.*packages\/daemon\/assets\/relay\.cjs/);
  assert.match(underiv?.reason ?? "", /underivable-subprocess-target:/);
  assert.match(wrongNone?.reason ?? "", /incomplete-subprocess-declaration:.*packages\/cli\/src\/commands\/whoami\.ts/);
  assert.match(missingPath?.reason ?? "", /unresolved-subprocess-target:/);
});

test("qfr4f-pin-5: reach-only gate fails closed across the entire R189 spawner-acquisition and aliasing matrix while recognized static forms derive exact targets (RED at f4681b9246)", () => {
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const nightly = [{ filename: "2026-12-18.md", content: `# Nightly\n\n- **Verdict: GREEN**\n- Started ${nowIso}, ended ${nowIso}, wall 10s (0 min)\n` }];
  const sf = "packages/daemon/test/synthetic-r189.real.test.ts";
  const helper = "packages/daemon/test/helpers/spawner-r189.ts";
  const target = "packages/daemon/src/adapters/qfr4f-synthetic.ts";
  const unrelated = "packages/daemon/src/adapters/qfr4f-unrelated.ts";
  const nodeArgs = `["${target}"]`;

  /** @type {Array<{ name: string; body: string; helperSrc?: string; mode: "fail-closed" | "derive" }>} */
  const matrix = [
    // All 19 review-189.md spawner-acquisition rows:
    { name: "dynamic named node", body: `const {spawn}=await import("node:child_process"); spawn(process.execPath, ${nodeArgs});`, mode: "fail-closed" },
    { name: "dynamic named bare", body: `const {spawn}=await import("child_process"); spawn(process.execPath, ${nodeArgs});`, mode: "fail-closed" },
    { name: "dynamic namespace node", body: `const cp=await import("node:child_process"); cp.spawn(process.execPath, ${nodeArgs});`, mode: "fail-closed" },
    { name: "dynamic namespace bare", body: `const cp=await import("child_process"); cp.spawn(process.execPath, ${nodeArgs});`, mode: "fail-closed" },
    { name: "dynamic destructure after import", body: `const cp=await import("node:child_process"); const {spawn}=cp; spawn(process.execPath, ${nodeArgs});`, mode: "fail-closed" },
    { name: "static named node", body: `import {spawn} from "node:child_process"; spawn(process.execPath, ${nodeArgs});`, mode: "derive" },
    { name: "static named bare", body: `import {spawn} from "child_process"; spawn(process.execPath, ${nodeArgs});`, mode: "derive" },
    { name: "static namespace node", body: `import * as cp from "node:child_process"; cp.spawn(process.execPath, ${nodeArgs});`, mode: "derive" },
    { name: "static default node", body: `import cp from "node:child_process"; cp.spawn(process.execPath, ${nodeArgs});`, mode: "derive" },
    { name: "require namespace node", body: `const cp=require("node:child_process"); cp.spawn(process.execPath, ${nodeArgs});`, mode: "derive" },
    { name: "createRequire named", body: `import {createRequire} from "node:module"; const req=createRequire(import.meta.url); const {spawn}=req("node:child_process"); spawn(process.execPath, ${nodeArgs});`, mode: "fail-closed" },
    { name: "helper reexport named", body: `import {spawn} from "./helpers/spawner-r189.js"; spawn(process.execPath, ${nodeArgs});`, helperSrc: `export {spawn} from "node:child_process";`, mode: "fail-closed" },
    { name: "worker named", body: `import {Worker} from "node:worker_threads"; new Worker("${target}");`, mode: "derive" },
    { name: "worker named bare", body: `import {Worker} from "worker_threads"; new Worker("${target}");`, mode: "derive" },
    { name: "worker default", body: `import wt from "node:worker_threads"; new wt.Worker("${target}");`, mode: "derive" },
    { name: "worker namespace", body: `import * as wt from "node:worker_threads"; new wt.Worker("${target}");`, mode: "derive" },
    { name: "execa named", body: `import {execa} from "execa"; execa(process.execPath, ${nodeArgs});`, mode: "fail-closed" },
    { name: "computed module", body: `const name=process.env.QFR4F_MODULE; const {spawn}=await import(name); spawn(process.execPath, ${nodeArgs});`, mode: "fail-closed" },
    { name: "eval built", body: `const cp=eval("require('node:child_process')"); cp.spawn(process.execPath, ${nodeArgs});`, mode: "fail-closed" },
    // Additional class-level aliasing, wrapping, re-export, and unknown-external rows:
    { name: "helper import+reexport", body: `import {spawn} from "./helpers/spawner-r189.js"; spawn(process.execPath, ${nodeArgs});`, helperSrc: `import {spawn} from "node:child_process"; export {spawn};`, mode: "fail-closed" },
    { name: "helper export const alias", body: `import {run} from "./helpers/spawner-r189.js"; run(process.execPath, ${nodeArgs});`, helperSrc: `import {spawn} from "node:child_process"; export const run = spawn;`, mode: "fail-closed" },
    { name: "local alias of named spawn", body: `import {spawn} from "node:child_process"; const s = spawn; s(process.execPath, ${nodeArgs});`, mode: "fail-closed" },
    { name: "promisify(execFile)", body: `import {execFile} from "node:child_process"; import {promisify} from "node:util"; const run = promisify(execFile); await run(process.execPath, ${nodeArgs});`, mode: "fail-closed" },
    { name: "spawn.call", body: `import {spawn} from "node:child_process"; spawn.call(null, process.execPath, ${nodeArgs});`, mode: "fail-closed" },
    { name: "ternary value ref", body: `import {spawn} from "node:child_process"; const fn = true ? spawn : null; fn(process.execPath, ${nodeArgs});`, mode: "fail-closed" },
    { name: "namespace destructure", body: `import * as cp from "node:child_process"; const {spawn} = cp; spawn(process.execPath, ${nodeArgs});`, mode: "fail-closed" },
    { name: "namespace bracket call", body: `import * as cp from "node:child_process"; cp["spawn"](process.execPath, ${nodeArgs});`, mode: "fail-closed" },
    { name: "import default-as alias", body: `import {default as cp} from "node:child_process"; cp.spawn(process.execPath, ${nodeArgs});`, mode: "derive" },
    { name: "createRequire computed string", body: `import {createRequire} from "node:module"; const req=createRequire(import.meta.url); const m="child"+"_process"; req(m).spawn(process.execPath, ${nodeArgs});`, mode: "fail-closed" },
    { name: "unknown third-party spawner pkg", body: `import {run} from "tinyspawn"; run(process.execPath, ${nodeArgs});`, mode: "fail-closed" },
  ];

  /**
   * @param {string} declHeader
   * @param {{ readonly body: string, readonly helperSrc?: string | undefined }} row
   * @param {string} changedFile
   */
  const runCase = (declHeader, row, changedFile) => {
    const src = `${declHeader}\n${row.body}\n`;
    /** @param {string} f */
    const read = (f) =>
      f === sf ? src : f === helper ? (row.helperSrc ?? "") : f === target ? "export const v = 1;\n" : f === unrelated ? "export const u = 1;\n" : "";
    /**
     * @param {string} from
     * @param {string} spec
     */
    const resolveImport = (from, spec) => (spec === "./helpers/spawner-r189.js" && from === sf ? helper : null);
    return selectGatePlan({
      baseRef: "a".repeat(40),
      headRef: "b".repeat(40),
      changedFiles: [changedFile],
      diffText: `diff --git a/${changedFile} b/${changedFile}\n+export const changed = 2;\n`,
      packageTests: { daemon: [sf], cli: [], tui: [] },
      fileSources: { get: read },
      resolveImport,
      nightlyEntries: nightly,
      nowMs: Date.now(),
    });
  };

  for (const row of matrix) {
    // 1. With `@gate-subprocess-targets: none`: EVERY row MUST RUN on BOTH target-changed and unrelated diffs.
    for (const changed of [target, unrelated]) {
      const plan = runCase("// @gate-subprocess-targets: none", row, changed);
      assert.equal(plan.mode, "reach-only", row.name);
      assert.equal(plan.packages.daemon.selectedSlow.length, 1, `${row.name} (${changed}) must RUN, not SKIP`);
      assert.equal(plan.packages.daemon.excludedSlow.length, 0, `${row.name} (${changed}) must not be excluded`);
    }
    // 2. With `@gate-subprocess-targets: <target>`:
    //    - fail-closed forms MUST STILL RUN on an unrelated diff (whatever is declared).
    //    - recognized static forms derive the exact target, so they RUN when target changes and SKIP on unrelated diff.
    const declOnUnrelated = runCase(`// @gate-subprocess-targets: ${target}`, row, unrelated);
    if (row.mode === "fail-closed") {
      assert.equal(declOnUnrelated.packages.daemon.selectedSlow.length, 1, `${row.name} fail-closed must RUN whatever is declared`);
    } else {
      assert.equal(declOnUnrelated.packages.daemon.excludedSlow.length, 1, `${row.name} recognized static form with exact target should SKIP on unrelated diff`);
      const declOnTarget = runCase(`// @gate-subprocess-targets: ${target}`, row, target);
      assert.equal(declOnTarget.packages.daemon.selectedSlow.length, 1, `${row.name} recognized static form must RUN when target changes`);
      assert.equal(declOnTarget.packages.daemon.selectedSlow[0]?.reason, `import-graph:${target}`, row.name);
    }
  }
});

test("qfr4f-pin-6: R192 rules R1/R2/R3 close inline -e spawner/argv/env, later repo path arguments on any program, and unresolved code-bearing arguments (RED at e84baa4beb)", () => {
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const nightly = [{ filename: "2026-12-19.md", content: `# Nightly\n\n- **Verdict: GREEN**\n- Started ${nowIso}, ended ${nowIso}, wall 10s (0 min)\n` }];
  const sf = "packages/daemon/test/synthetic-r192.real.test.ts";
  const target = "packages/daemon/assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs";
  const launcher = "packages/daemon/src/adapters/qfr4f-launcher.mjs";
  const unrelated = "packages/daemon/src/adapters/qfr4f-unrelated.ts";

  /**
   * @param {string} src
   * @param {string} changedFile
   * @param {Record<string, string>} [extraFiles]
   */
  const runPlan = (src, changedFile, extraFiles = {}) => {
    /** @type {Record<string, string>} */
    const files = {
      [sf]: src,
      [target]: "module.exports = 1;\n",
      [launcher]: "console.log(process.argv[2] ?? 'ok');\n",
      [unrelated]: "export const u = 1;\n",
      ...extraFiles,
    };
    return selectGatePlan({
      baseRef: "a".repeat(40),
      headRef: "b".repeat(40),
      changedFiles: [changedFile],
      diffText: `diff --git a/${changedFile} b/${changedFile}\n+export const changed = 2;\n`,
      packageTests: { daemon: [sf], cli: [], tui: [] },
      fileSources: { get: (f) => files[f] ?? "" },
      resolveImport: () => null,
      nightlyEntries: nightly,
      nowMs: Date.now(),
    });
  };

  // Reviewer gap-pin row 1 (verbatim R192 F1): inline -e subprocess hides a repo target passed as argv
  const gapRow1 = [
    "// @gate-subprocess-targets: none",
    "import {spawn} from 'node:child_process';",
    "import path from 'node:path';",
    `const targetPath = path.resolve(process.cwd(), '..', '..', '${target}');`,
    `const INLINE = "import('node:child_process').then(({spawn}) => spawn(process.execPath, [process.argv[1]]))";`,
    "spawn(process.execPath, ['-e', INLINE, targetPath]);",
  ].join("\n");
  for (const chg of [target, unrelated]) {
    const p = runPlan(gapRow1, chg);
    assert.equal(p.mode, "reach-only");
    assert.equal(p.packages.daemon.selectedSlow.length, 1, `R192 gap row 1 (${chg}) must RUN`);
  }

  // Reviewer gap-pin row 2 (verbatim R192 F2): non-inline Node script hides second repo path argument
  const gapRow2 = [
    `// @gate-subprocess-targets: ${launcher}`,
    "import {spawn} from 'node:child_process';",
    `spawn(process.execPath,['${launcher}','${target}']);`,
  ].join("\n");
  for (const chg of [target, unrelated]) {
    const p = runPlan(gapRow2, chg);
    assert.equal(p.mode, "reach-only");
    assert.equal(p.packages.daemon.selectedSlow.length, 1, `R192 gap row 2 (${chg}) must RUN when second repo arg omitted`);
    assert.match(p.packages.daemon.selectedSlow[0]?.reason ?? "", /incomplete-subprocess-declaration:.*activity-relay\.cjs/);
  }
  // Positive control for row 2: once BOTH clean script and target are declared, unrelated skips and target-change selects by import-graph.
  const gapRow2Complete = gapRow2.replace(`// @gate-subprocess-targets: ${launcher}`, `// @gate-subprocess-targets: ${launcher}, ${target}`);
  assert.equal(runPlan(gapRow2Complete, unrelated).packages.daemon.excludedSlow.length, 1, "complete row 2 skips on unrelated diff");
  assert.equal(runPlan(gapRow2Complete, target).packages.daemon.selectedSlow[0]?.reason, `import-graph:${target}`);

  // Additional R1/R2/R3 cases:
  /** @type {[label: string, src: string][]} */
  const mustRunCases = [
    ["R1: external binary with repo path arg", `// @gate-subprocess-targets: none\nimport {spawnSync} from 'node:child_process';\nspawnSync('git', ['hash-object', '${target}']);`],
    ["R1: outer JSON argv carries repo path", `// @gate-subprocess-targets: ${launcher}\nimport {spawnSync} from 'node:child_process';\nspawnSync(process.execPath, ['${launcher}', JSON.stringify([process.execPath, '${target}'])]);`],
    ["R2: inline -e reading process.argv", `// @gate-subprocess-targets: none\nimport {spawnSync} from 'node:child_process';\nspawnSync(process.execPath, ['-e', 'console.log(process.argv[1])', 'ok']);`],
    ["R2: inline --eval reading process.env", `// @gate-subprocess-targets: none\nimport {spawnSync} from 'node:child_process';\nspawnSync(process.execPath, ['--eval', 'console.log(process.env.FOO)']);`],
    ["R2: inline -e calling require()", `// @gate-subprocess-targets: none\nimport {spawnSync} from 'node:child_process';\nspawnSync(process.execPath, ['-e', "const net = require('node:net'); console.log(Boolean(net))"]);`],
    ["R2: inline --eval= mentioning import", `// @gate-subprocess-targets: none\nimport {spawnSync} from 'node:child_process';\nspawnSync(process.execPath, ["--eval=import('node:fs')"]);`],
    ["R3: unresolved --import loader arg", `// @gate-subprocess-targets: ${launcher}\nimport {spawnSync} from 'node:child_process';\nspawnSync(process.execPath, ['--import', loaderPath, '${launcher}']);`],
    ["R3: omitted repo file in --import loader arg", `// @gate-subprocess-targets: ${launcher}\nimport {spawnSync} from 'node:child_process';\nspawnSync(process.execPath, ['--import', '${target}', '${launcher}']);`],
    ["R3: unresolved code-bearing path.resolve arg after script", `// @gate-subprocess-targets: ${launcher}\nimport {spawnSync} from 'node:child_process';\nimport {resolve} from 'node:path';\nspawnSync(process.execPath, ['${launcher}', resolve(dynamicDir, 'worker.mjs')]);`],
    ["R3: unresolved string-concat code arg after script", `// @gate-subprocess-targets: ${launcher}\nimport {spawnSync} from 'node:child_process';\nspawnSync(process.execPath, ['${launcher}', dynamicDir + '/worker.cjs']);`],
    ["R3: python3 -c inline code", `// @gate-subprocess-targets: none\nimport {spawnSync} from 'node:child_process';\nspawnSync('python3', ['-c', 'print(1)']);`],
  ];
  for (const [label, src] of mustRunCases) {
    const p = runPlan(src, unrelated);
    assert.equal(p.packages.daemon.selectedSlow.length, 1, `${label} must RUN on unrelated diff`);
  }

  // R2 safe control: pure arithmetic inline -e with no spawner/loader and no process.argv/env skips on unrelated diff
  const safeInline = [
    "// @gate-subprocess-targets: none",
    "import {spawnSync} from 'node:child_process';",
    "spawnSync(process.execPath, ['-e', 'console.log(1 + 2)']);",
  ].join("\n");
  assert.equal(runPlan(safeInline, unrelated).packages.daemon.excludedSlow.length, 1, "pure arithmetic inline -e skips on unrelated diff");
});

test("qfr4f-pin-7: R200 Round-5 recursive helper/launcher R3 analysis forces RUN on dynamic launchers at any depth and allows fixed-script data-only launchers (RED at 4b6ecf6bfd)", () => {
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const nightly = [{ filename: "2026-12-19.md", content: `# Nightly\n\n- **Verdict: GREEN**\n- Started ${nowIso}, ended ${nowIso}, wall 10s (0 min)\n` }];
  const sf = "packages/daemon/test/synthetic-r200.real.test.ts";
  const launcher = "packages/daemon/src/adapters/r200-launcher.mjs";
  const launcherB = "packages/daemon/src/adapters/r200-launcher-b.mjs";
  const subHelper = "packages/daemon/test/helpers/r200-sub-helper.mjs";
  const fixedChild = "packages/daemon/src/adapters/r200-fixed-child.mjs";
  const unrelated = "packages/daemon/src/adapters/r200-unrelated.ts";

  /**
   * @param {Record<string, string>} files
   * @param {string} changedFile
   */
  const runPlan = (files, changedFile) => {
    /** @type {Record<string, string>} */
    const allFiles = { [unrelated]: "export const u = 1;\n", ...files };
    /**
     * @param {string} from
     * @param {string} spec
     */
    const resolveImport = (from, spec) => {
      if (spec === "./r200-sub-helper.mjs" && from === launcher) return subHelper;
      if (spec === "./r200-fixed-child.mjs" && from === launcher) return fixedChild;
      return null;
    };
    return selectGatePlan({
      baseRef: "a".repeat(40),
      headRef: "b".repeat(40),
      changedFiles: [changedFile],
      diffText: `diff --git a/${changedFile} b/${changedFile}\n+export const changed = 2;\n`,
      packageTests: { daemon: [sf], cli: [], tui: [] },
      fileSources: { get: (f) => allFiles[f] },
      resolveImport,
      nightlyEntries: nightly,
      nowMs: Date.now(),
    });
  };

  // 1. Exact R200 reviewer failing case: static launcher.mjs executes spawn(process.execPath, [process.argv[2]])
  const r200DynamicLauncher = runPlan(
    {
      [sf]: `// @gate-subprocess-targets: ${launcher}\nimport { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, ['${launcher}', process.env.SCRIPT]);\n`,
      [launcher]: "import { spawn } from 'node:child_process';\nspawn(process.execPath, [process.argv[2]]);\n",
    },
    unrelated,
  );
  assert.equal(r200DynamicLauncher.mode, "reach-only");
  assert.equal(r200DynamicLauncher.packages.daemon.selectedSlow.length, 1, "R200 dynamic launcher must RUN on unrelated diff");
  assert.match(r200DynamicLauncher.packages.daemon.selectedSlow[0]?.reason ?? "", /underivable-subprocess-target:.*r200-launcher\.mjs/);

  // 2. Generic JSON-argv launcher (like R192 orphan-reaper-launcher.mjs)
  const genericJsonLauncher = runPlan(
    {
      [sf]: `// @gate-subprocess-targets: ${launcher}\nimport { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, ['${launcher}', JSON.stringify(['/bin/sh', '-c', 'echo hi'])]);\n`,
      [launcher]: "import { spawn } from 'node:child_process';\nconst [file, ...args] = JSON.parse(process.argv[2]);\nif (file === '/bin/sh') spawn('/bin/sh', args);\nelse if (file === process.execPath) spawn(process.execPath, args);\n",
    },
    unrelated,
  );
  assert.equal(genericJsonLauncher.packages.daemon.selectedSlow.length, 1, "generic JSON-argv launcher must RUN");
  assert.match(genericJsonLauncher.packages.daemon.selectedSlow[0]?.reason ?? "", /underivable-subprocess-target:.*r200-launcher\.mjs/);

  // 3. 2-hop chained launcher (test -> launcher -> launcherB -> spawn(process.execPath, [process.argv[2]]))
  const twoHopLauncher = runPlan(
    {
      [sf]: `// @gate-subprocess-targets: ${launcher}, ${launcherB}\nimport { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, ['${launcher}', process.env.SCRIPT]);\n`,
      [launcher]: `import { spawn } from 'node:child_process';\nspawn(process.execPath, ['${launcherB}', process.argv[2]]);\n`,
      [launcherB]: "import { spawn } from 'node:child_process';\nspawn(process.execPath, [process.argv[2]]);\n",
    },
    unrelated,
  );
  assert.equal(twoHopLauncher.packages.daemon.selectedSlow.length, 1, "2-hop chained dynamic launcher must RUN");
  assert.match(twoHopLauncher.packages.daemon.selectedSlow[0]?.reason ?? "", /underivable-subprocess-target:.*r200-launcher-b\.mjs/);

  // 4. Launcher importing a sub-helper that spawns env-derived script
  const importedSubLauncher = runPlan(
    {
      [sf]: `// @gate-subprocess-targets: ${launcher}\nimport { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, ['${launcher}']);\n`,
      [launcher]: "import { run } from './r200-sub-helper.mjs';\nrun();\n",
      [subHelper]: "import { spawn } from 'node:child_process';\nexport function run() { spawn(process.execPath, [process.env.SCRIPT]); }\n",
    },
    unrelated,
  );
  assert.equal(importedSubLauncher.packages.daemon.selectedSlow.length, 1, "launcher importing dynamic sub-helper must RUN");
  assert.match(importedSubLauncher.packages.daemon.selectedSlow[0]?.reason ?? "", /underivable-subprocess-target:.*r200-sub-helper\.mjs/);

  // 5. Launcher with argv-derived --import loader flag before static child
  const argvLoaderLauncher = runPlan(
    {
      [sf]: `// @gate-subprocess-targets: ${launcher}, ${fixedChild}\nimport { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, ['${launcher}', process.env.LOADER]);\n`,
      [launcher]: `import { spawn } from 'node:child_process';\nspawn(process.execPath, ['--import', process.argv[2], '${fixedChild}']);\n`,
      [fixedChild]: "console.log('ok');\n",
    },
    unrelated,
  );
  assert.equal(argvLoaderLauncher.packages.daemon.selectedSlow.length, 1, "launcher with argv-derived --import must RUN");

  // 6. Spread of caller-supplied nodeArgs before static script forces RUN (no nodeArgs exception)
  const nodeArgsSpread = runPlan(
    {
      [sf]: `// @gate-subprocess-targets: ${fixedChild}\nimport { spawnSync } from 'node:child_process';\nconst opts = { nodeArgs: ['--import', process.env.SCRIPT] };\nspawnSync(process.execPath, [...(opts.nodeArgs ?? []), '${fixedChild}']);\n`,
      [fixedChild]: "console.log('ok');\n",
    },
    unrelated,
  );
  assert.equal(nodeArgsSpread.packages.daemon.selectedSlow.length, 1, "spread of nodeArgs before script must RUN");

  // 7. Positive control: fixed-program + fixed-script literal launcher with data-only argv
  const fixedLauncherSrc = `import { spawn } from 'node:child_process';\nspawn(process.execPath, ['${fixedChild}', String(Number(process.argv[2]))]);\n`;
  const fixedChildSrc = "console.log(Number(process.argv[2]) + 1);\n";
  // 7a. Omitting transitive fixedChild from declaration must RUN (proving recursive target propagation)
  const missingTransitive = runPlan(
    {
      [sf]: `// @gate-subprocess-targets: ${launcher}\nimport { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, ['${launcher}', '8080']);\n`,
      [launcher]: fixedLauncherSrc,
      [fixedChild]: fixedChildSrc,
    },
    unrelated,
  );
  assert.equal(missingTransitive.packages.daemon.selectedSlow.length, 1, "omitting transitive fixed child must RUN");
  assert.match(missingTransitive.packages.daemon.selectedSlow[0]?.reason ?? "", /incomplete-subprocess-declaration:.*r200-fixed-child\.mjs/);

  // 7b. Declaring BOTH launcher and fixedChild skips on unrelated diff and RUNS when either changes
  const completeFixedFiles = {
    [sf]: `// @gate-subprocess-targets: ${launcher}, ${fixedChild}\nimport { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, ['${launcher}', '8080']);\n`,
    [launcher]: fixedLauncherSrc,
    [fixedChild]: fixedChildSrc,
  };
  assert.equal(runPlan(completeFixedFiles, unrelated).packages.daemon.excludedSlow.length, 1, "complete fixed-script launcher skips on unrelated diff");
  assert.equal(runPlan(completeFixedFiles, launcher).packages.daemon.selectedSlow[0]?.reason, `import-graph:${launcher}`);
  assert.equal(runPlan(completeFixedFiles, fixedChild).packages.daemon.selectedSlow[0]?.reason, `import-graph:${fixedChild}`);

  // 8. R204 F1 reviewer matrix case: src launcher under packages/daemon/src/adapters/ imports a
  // sibling src helper (./r204-helper.mjs) whose spawn takes an env-derived script -> MUST RUN;
  // data-only sibling src helper control -> MUST SKIP on unrelated diff.
  const srcSiblingHelper = "packages/daemon/src/adapters/r204-helper.mjs";
  /**
   * @param {string} siblingSrc
   * @param {string} [changedFile]
   */
  const runSrcSiblingPlan = (siblingSrc, changedFile = unrelated) => {
    /** @type {Record<string, string>} */
    const allFiles = {
      [sf]: `// @gate-subprocess-targets: ${launcher}\nimport { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, ['${launcher}']);\n`,
      [launcher]: "import { run } from './r204-helper.mjs';\nrun();\n",
      [srcSiblingHelper]: siblingSrc,
      [unrelated]: "export const u = 1;\n",
    };
    /**
     * @param {string} from
     * @param {string} spec
     */
    const resolveImport = (from, spec) => (spec === "./r204-helper.mjs" && from === launcher ? srcSiblingHelper : null);
    return selectGatePlan({
      baseRef: "a".repeat(40),
      headRef: "b".repeat(40),
      changedFiles: [changedFile],
      diffText: `diff --git a/${changedFile} b/${changedFile}\n+export const changed = 2;\n`,
      packageTests: { daemon: [sf], cli: [], tui: [] },
      fileSources: { get: (f) => allFiles[f] },
      resolveImport,
      nightlyEntries: nightly,
      nowMs: Date.now(),
    });
  };
  const r204DynamicSibling = runSrcSiblingPlan(
    "import { spawn } from 'node:child_process';\nexport function run() { spawn(process.execPath, [process.env.SCRIPT]); }\n",
  );
  assert.equal(r204DynamicSibling.mode, "reach-only");
  assert.equal(r204DynamicSibling.packages.daemon.selectedSlow.length, 1, "R204 F1 src sibling helper with env-derived spawn must RUN");
  assert.match(r204DynamicSibling.packages.daemon.selectedSlow[0]?.reason ?? "", /underivable-subprocess-target:.*r204-helper\.mjs/);

  const r204DataOnlySibling = runSrcSiblingPlan("export function run() { return 42; }\n");
  assert.equal(r204DataOnlySibling.packages.daemon.excludedSlow.length, 1, "R204 F1 data-only src sibling helper control must SKIP on unrelated diff");
  assert.equal(runSrcSiblingPlan("export function run() { return 42; }\n", srcSiblingHelper).packages.daemon.selectedSlow[0]?.reason, `import-graph:${srcSiblingHelper}`);
});

test("qfr4f-pin-8: R206 per-root cache-key neutrality and invalidation across mutated launchers under shared analysisCache", async () => {
  const coreMod = await import("./gate-selector-core.mjs");
  const fixedTest = "packages/daemon/test/r206-fixed.real.test.ts";
  const dynamicTest = "packages/daemon/test/r206-dynamic.real.test.ts";
  const fixedLauncher = "packages/daemon/src/adapters/r206-fixed-launcher.mjs";
  const dynamicLauncher = "packages/daemon/src/adapters/r206-dynamic-launcher.mjs";
  const unrelated = "packages/daemon/src/domain/r206-unrelated.ts";
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const nightly = [
    {
      filename: "2026-12-19.md",
      content: `# Nightly\n\n- **Verdict: GREEN**\n- Started ${nowIso}, ended ${nowIso}, wall 10s (0 min)\n`,
    },
  ];

  /**
   * @param {string} dynamicLauncherSrc
   * @param {import("./gate-selector-core.mjs").GateAnalysisCache | null} [sharedCache]
   */
  const runBoth = (dynamicLauncherSrc, sharedCache = null) => {
    /** @type {Record<string, string>} */
    const files = {
      [fixedTest]: `// @gate-subprocess-targets: ${fixedLauncher}\nimport { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, ['${fixedLauncher}']);\n`,
      [dynamicTest]: `// @gate-subprocess-targets: ${dynamicLauncher}\nimport { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, ['${dynamicLauncher}']);\n`,
      [fixedLauncher]: "console.log('fixed-only');\n",
      [dynamicLauncher]: dynamicLauncherSrc,
      [unrelated]: "export const x = 1;\n",
    };
    return selectGatePlan({
      baseRef: "a".repeat(40),
      headRef: "b".repeat(40),
      changedFiles: [unrelated],
      diffText: `diff --git a/${unrelated} b/${unrelated}\n+export const y = 2;\n`,
      packageTests: { daemon: [fixedTest, dynamicTest], cli: [], tui: [] },
      fileSources: { get: (f) => files[f] },
      resolveImport: () => null,
      nightlyEntries: nightly,
      nowMs: Date.now(),
      ...(sharedCache ? { analysisCache: sharedCache } : {}),
    });
  };

  const dynSrc = "import { spawn } from 'node:child_process';\nspawn(process.execPath, [process.env.SCRIPT]);\n";
  const dataSrc = "console.log('data-only');\n";

  /** @type {(import("./gate-selector-core.mjs").GateAnalysisCache | null)[]} */
  const caches = [null];
  if (typeof coreMod.createGateAnalysisCache === "function") {
    caches.push(coreMod.createGateAnalysisCache());
  }

  for (const sharedCache of caches) {
    const p1 = runBoth(dynSrc, sharedCache);
    assert.equal(p1.mode, "reach-only");
    assert.deepEqual(
      p1.packages.daemon.excludedSlow.map((x) => x.pkgRel),
      ["test/r206-fixed.real.test.ts"],
      "fixed launcher must SKIP while env-derived launcher RUNs in same plan",
    );
    assert.deepEqual(
      p1.packages.daemon.selectedSlow.map((x) => x.pkgRel),
      ["test/r206-dynamic.real.test.ts"],
      "env-derived launcher must RUN in same plan (kills coarse single-key cache mutant)",
    );

    const p2 = runBoth(dataSrc, sharedCache);
    assert.deepEqual(
      p2.packages.daemon.excludedSlow.map((x) => x.pkgRel),
      ["test/r206-dynamic.real.test.ts", "test/r206-fixed.real.test.ts"],
      "mutating dynamic launcher to data-only must flip to SKIP",
    );

    const p3 = runBoth(dynSrc, sharedCache);
    assert.deepEqual(
      p3.packages.daemon.selectedSlow.map((x) => x.pkgRel),
      ["test/r206-dynamic.real.test.ts"],
      "mutating back to env-derived launcher must flip back to RUN",
    );
  }
});

test("qfr4f-pin-8b (workspaces-39r49 L871): shared analysisCache invalidates closureSources when resolveImport identity is stable", async () => {
  const { createGateAnalysisCache } = await import("./gate-selector-core.mjs");
  const fixedTest = "packages/daemon/test/l871-fixed.real.test.ts";
  const dynamicTest = "packages/daemon/test/l871-dynamic.real.test.ts";
  const fixedLauncher = "packages/daemon/src/adapters/l871-fixed-launcher.mjs";
  const dynamicLauncher = "packages/daemon/src/adapters/l871-dynamic-launcher.mjs";
  const unrelated = "packages/daemon/src/domain/l871-unrelated.ts";
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const nightly = [
    {
      filename: "2026-12-19.md",
      content: `# Nightly\n\n- **Verdict: GREEN**\n- Started ${nowIso}, ended ${nowIso}, wall 10s (0 min)\n`,
    },
  ];
  const dynSrc = "import { spawn } from 'node:child_process';\nspawn(process.execPath, [process.env.SCRIPT]);\n";
  const dataSrc = "console.log('data-only');\n";
  /** @type {Record<string, string>} */
  const files = {
    [fixedTest]: `// @gate-subprocess-targets: ${fixedLauncher}\nimport { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, ['${fixedLauncher}']);\n`,
    [dynamicTest]: `// @gate-subprocess-targets: ${dynamicLauncher}\nimport { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, ['${dynamicLauncher}']);\n`,
    [fixedLauncher]: "console.log('fixed-only');\n",
    [dynamicLauncher]: dynSrc,
    [unrelated]: "export const x = 1;\n",
  };
  const stableResolveImport = () => null;
  const sharedArgs = {
    baseRef: "a".repeat(40),
    headRef: "b".repeat(40),
    changedFiles: [unrelated],
    diffText: `diff --git a/${unrelated} b/${unrelated}\n+export const y = 2;\n`,
    packageTests: { daemon: [fixedTest, dynamicTest], cli: [], tui: [] },
    fileSources: { get: /** @param {string} f */ (f) => files[f] },
    resolveImport: stableResolveImport,
    nightlyEntries: nightly,
    nowMs: Date.now(),
    analysisCache: createGateAnalysisCache(),
  };

  const p1 = selectGatePlan(sharedArgs);
  assert.deepEqual(p1.packages.daemon.selectedSlow.map((x) => x.pkgRel), ["test/l871-dynamic.real.test.ts"]);
  assert.deepEqual(p1.packages.daemon.excludedSlow.map((x) => x.pkgRel), ["test/l871-fixed.real.test.ts"]);

  files[dynamicLauncher] = dataSrc;
  const p2 = selectGatePlan(sharedArgs);
  assert.deepEqual(
    p2.packages.daemon.excludedSlow.map((x) => x.pkgRel),
    ["test/l871-dynamic.real.test.ts", "test/l871-fixed.real.test.ts"],
    "stable-resolver cache must invalidate when launcher source flips to data-only",
  );

  files[dynamicLauncher] = dynSrc;
  const p3 = selectGatePlan(sharedArgs);
  assert.deepEqual(
    p3.packages.daemon.selectedSlow.map((x) => x.pkgRel),
    ["test/l871-dynamic.real.test.ts"],
    "stable-resolver cache must invalidate when launcher source flips back to dynamic",
  );
});
