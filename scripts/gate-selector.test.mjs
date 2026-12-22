import { hermeticGitEnv, scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import {
  MAX_NIGHTLY_AGE_MS,
  SAFE_STATIC_EXTERNAL_IMPORTS,
  SHARED_ARTERIES,
  buildVitestArgs,
  detectDynamicReachIndicator,
  evaluateNightlyReports,
  extractChangedIdentifiers,
  extractImportSpecifiers,
  extractPackageBinSources,
  extractVitestLoaderCalls,
  formatSelectionReport,
  isAllowedExternalImport,
  isCensusTestFile,
  isSlowTestFile,
  matchSharedArteries,
  parseNightlyReport,
  parseSubprocessTargetDeclaration,
  selectGatePlan,
} from "./gate-selector-core.mjs";

scrubInheritedGitEnv();

const REPO_ROOT = resolve(import.meta.dirname, "..");
const SELECTOR_CLI = join(REPO_ROOT, "scripts", "gate-selector.mjs");

const NOW_ISO = "2026-12-08T05:00:00Z";
const NOW_MS = Date.parse(NOW_ISO);

function makeNightlyMd({ date = "2026-12-08", verdict = "GREEN", sha = "9c06ff3edda51ec5bcd3c02d6b3e630eea5f21d6", started = "2026-12-08T04:10:00Z", ended = "2026-12-08T04:45:00Z" } = {}) {
  return [
    `# Nightly full gate, ${date}`,
    "",
    `- **Verdict: ${verdict}**`,
    `- release-7: \`${sha}\``,
    `- Started ${started}, ended ${ended}, wall 2100s (35 min)`,
    "- Worktree: `/home/jima/Work/openrig/.rig-worktrees/nightly-test` (detached; removed after the run, see below)",
    "- Gate: `scripts/run-merge-gate.sh --workers 6` through heavy-run; logs in `/tmp/logs/`",
    "- npm ci exit 0",
    "",
    "## Failures",
    "",
    verdict === "GREEN" ? "None reported." : "### daemon\n```\nFAIL test/boom.test.ts\n```",
    "",
  ].join("\n");
}

test("SHARED_ARTERIES pins all eight required artery categories and excludes ordinary leaf files", () => {
  const ids = SHARED_ARTERIES.map((a) => a.id);
  assert.deepEqual(ids, [
    "test-helpers-and-harnesses",
    "vitest-configs",
    "scripts",
    "package-json",
    "lockfiles",
    "event-bus",
    "db-schema-and-migrations",
    "daemon-entry-and-composition-roots",
  ]);

  /** @type {[file: string, arteryId: string][]} */
  const positiveCases = [
    ["test/hermetic-env.setup.ts", "test-helpers-and-harnesses"],
    ["packages/daemon/test/helpers/scenario-daemon.ts", "test-helpers-and-harnesses"],
    ["packages/daemon/test/harness/tmux-exec-load.ts", "test-helpers-and-harnesses"],
    ["packages/daemon/test/hc-private-core.ts", "test-helpers-and-harnesses"],
    ["packages/daemon/test/review-fixtures.ts", "test-helpers-and-harnesses"],
    ["packages/cli/test/helpers/fake-daemon.ts", "test-helpers-and-harnesses"],
    ["packages/cli/test/fetch-guard.ts", "test-helpers-and-harnesses"],
    ["packages/cli/test/live-daemon-guard.ts", "test-helpers-and-harnesses"],
    ["packages/cli/test/hermetic-env.setup.ts", "test-helpers-and-harnesses"],
    ["packages/tui/test/helpers/tui-harness.ts", "test-helpers-and-harnesses"],
    ["packages/ui/test/setup.ts", "test-helpers-and-harnesses"],
    ["packages/ui/test/palette-classes.ts", "test-helpers-and-harnesses"],
    ["vitest.config.ts", "vitest-configs"],
    ["packages/daemon/vitest.config.ts", "vitest-configs"],
    ["packages/cli/vitest.opt-in.config.ts", "vitest-configs"],
    ["scripts/run-merge-gate.sh", "scripts"],
    ["scripts/gate-selector.mjs", "scripts"],
    ["package.json", "package-json"],
    ["packages/daemon/package.json", "package-json"],
    ["packages/cli/package.json", "package-json"],
    ["package-lock.json", "lockfiles"],
    ["packages/daemon/src/domain/event-bus.ts", "event-bus"],
    ["packages/daemon/src/adapters/sqlite-rig-event-log.ts", "event-bus"],
    ["packages/daemon/src/db/connection.ts", "db-schema-and-migrations"],
    ["packages/daemon/src/db/all-migrations.ts", "db-schema-and-migrations"],
    ["packages/daemon/src/db/migrations/145_node_seat_mcp_servers.ts", "db-schema-and-migrations"],
    ["packages/daemon/src/index.ts", "daemon-entry-and-composition-roots"],
    ["packages/daemon/src/startup.ts", "daemon-entry-and-composition-roots"],
    ["packages/daemon/src/server.ts", "daemon-entry-and-composition-roots"],
    ["packages/daemon/src/adapters/compose-rig-repository.ts", "daemon-entry-and-composition-roots"],
    ["packages/daemon/src/adapters/sqlite-lifecycle-b-composition.ts", "daemon-entry-and-composition-roots"],
    ["packages/cli/src/index.ts", "daemon-entry-and-composition-roots"],
    ["packages/cli/src/bin-wrapper.ts", "daemon-entry-and-composition-roots"],
    ["packages/tui/src/index.ts", "daemon-entry-and-composition-roots"],
    ["packages/tui/src/main.ts", "daemon-entry-and-composition-roots"],
  ];

  for (const [file, expectedId] of positiveCases) {
    const hits = matchSharedArteries([file]);
    assert.ok(hits.length >= 1, `expected ${file} to match shared artery ${expectedId}`);
    assert.equal(hits[0]?.arteryId, expectedId, `expected ${file} -> ${expectedId}, got ${hits[0]?.arteryId}`);
  }

  // Dynamic package.json bin entries catch any future bin source even outside static filenames.
  assert.deepEqual(
    extractPackageBinSources("foo", { bin: { tool: "dist/custom-entry.js" } }),
    ["packages/foo/src/custom-entry.ts"],
  );
  const dynamicBinHits = matchSharedArteries(["packages/foo/src/custom-entry.ts"], {
    extraEntryFiles: ["packages/foo/src/custom-entry.ts"],
  });
  assert.equal(dynamicBinHits.length, 1);
  assert.equal(dynamicBinHits[0]?.arteryId, "daemon-entry-and-composition-roots");

  const nonArteryLeafFiles = [
    "packages/daemon/src/domain/policies/parked-owner-lifecycle.ts",
    "packages/cli/src/commands/seat.ts",
    "packages/cli/src/daemon-refusal.ts",
    "packages/tui/src/view/status-bar.ts",
    "packages/daemon/test/workspaces-k5id-pump-watchdog-hygiene.test.ts",
    "packages/daemon/test/hc-tripwire-probe.opt-in.ts",
  ];
  assert.deepEqual(matchSharedArteries(nonArteryLeafFiles), []);
});

test("repo census: every shared non-test harness under packages/*/test/ and every package.json bin target hits SHARED_ARTERIES (qlw7 F2)", () => {
  const packagesDir = join(REPO_ROOT, "packages");
  const pkgNames = readdirSync(packagesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  /**
   * @param {string} dir
   * @param {string[]} [out]
   * @returns {string[]}
   */
  const walk = (dir, out = []) => {
    if (!existsSync(dir)) return out;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, out);
      else if (entry.isFile()) out.push(full);
    }
    return out;
  };

  // 1. Census every non-test file under packages/*/test/ that is imported by another test file
  //    or referenced in a package vitest.config.ts setupFiles/globalSetup.
  const allTestFiles = [];
  for (const pkg of pkgNames) {
    for (const file of walk(join(packagesDir, pkg, "test"))) {
      if (/\.test\.[cm]?[jt]sx?$/.test(file)) allTestFiles.push(file);
    }
  }
  const importedSharedHarnesses = new Set();
  /**
   * @param {string} fromAbs
   * @param {string} spec
   */
  const resolveLocal = (fromAbs, spec) => {
    const base = resolve(dirname(fromAbs), spec);
    const stem = base.replace(/\.[cm]?js$/, "");
    for (const candidate of [
      base,
      `${stem}.ts`,
      `${stem}.tsx`,
      `${stem}.mts`,
      `${stem}.js`,
      `${stem}.mjs`,
      `${stem}.cjs`,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.js`,
      `${base}.mjs`,
      join(base, "index.ts"),
      join(base, "index.js"),
    ]) {
      try {
        if (statSync(candidate).isFile()) return relative(REPO_ROOT, candidate).replace(/\\/g, "/");
      } catch {
        // continue
      }
    }
    return null;
  };

  for (const testAbs of allTestFiles) {
    const src = readFileSync(testAbs, "utf8");
    for (const spec of extractImportSpecifiers(src)) {
      if (!spec.startsWith(".")) continue;
      const resolved = resolveLocal(testAbs, spec);
      if (
        resolved
        && /^packages\/[^/]+\/test\//.test(resolved)
        && !/\.test\.[cm]?[jt]sx?$/.test(resolved)
      ) {
        importedSharedHarnesses.add(resolved);
      }
    }
  }
  // Also include every setupFiles / globalSetup target under packages/*/test/ from packages/*/vitest*.config.*
  for (const pkg of pkgNames) {
    for (const entry of readdirSync(join(packagesDir, pkg))) {
      if (!/^vitest(?:\.[^/]+)?\.config\.[cm]?[jt]s$/.test(entry)) continue;
      const cfgPath = join(packagesDir, pkg, entry);
      const cfgSrc = readFileSync(cfgPath, "utf8");
      const re = /["']((?:\.\.?\/|test\/)[^"']+)["']/g;
      let m;
      while ((m = re.exec(cfgSrc)) !== null) {
        const setupSpec = m[1];
        assert.ok(setupSpec, `${cfgPath}: the setup file pattern matched without a path`);
        const resolved = resolveLocal(cfgPath, setupSpec);
        if (resolved && /^packages\/[^/]+\/test\//.test(resolved)) {
          importedSharedHarnesses.add(resolved);
        }
      }
    }
  }

  assert.ok(importedSharedHarnesses.size > 0, "expected non-empty shared test harness census");
  for (const expected of [
    "packages/daemon/test/hc-private-core.ts",
    "packages/cli/test/fetch-guard.ts",
    "packages/daemon/test/review-fixtures.ts",
    "packages/cli/test/live-daemon-guard.ts",
    "packages/ui/test/setup.ts",
  ]) {
    assert.ok(importedSharedHarnesses.has(expected), `census should discover ${expected}`);
  }
  const missedHarnesses = [...importedSharedHarnesses]
    .sort()
    .filter((rel) => !matchSharedArteries([rel]).some((h) => h.arteryId === "test-helpers-and-harnesses"));
  assert.deepEqual(
    missedHarnesses,
    [],
    `shared test harnesses missing from SHARED_ARTERIES: ${missedHarnesses.join(", ")}`,
  );

  // 2. Census every package.json "bin" target across root and packages/*
  const binSources = new Set();
  for (const pkg of pkgNames) {
    const pkgJsonPath = join(packagesDir, pkg, "package.json");
    if (!existsSync(pkgJsonPath)) continue;
    const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    for (const srcRel of extractPackageBinSources(pkg, pkgJson)) {
      assert.equal(existsSync(join(REPO_ROOT, srcRel)), true, `bin source must exist on disk: ${srcRel}`);
      binSources.add(srcRel);
    }
  }
  assert.ok(binSources.has("packages/cli/src/bin-wrapper.ts"), "census must discover packages/cli/src/bin-wrapper.ts");
  assert.ok(binSources.has("packages/tui/src/main.ts"), "census must discover packages/tui/src/main.ts");
  const missedBins = [...binSources]
    .sort()
    .filter((rel) => !matchSharedArteries([rel]).some((h) => h.arteryId === "daemon-entry-and-composition-roots"));
  assert.deepEqual(
    missedBins,
    [],
    `package.json bin targets missing from SHARED_ARTERIES: ${missedBins.join(", ")}`,
  );
});

test("parseNightlyReport and evaluateNightlyReports follow verify-ops nightly-gate.sh format and 26 h boundary", () => {
  assert.equal(MAX_NIGHTLY_AGE_MS, 26 * 3600 * 1000);

  // Fresh GREEN dry-run (first nightly format recorded by verify-ops)
  const dryRunContent = makeNightlyMd({
    date: "2026-12-07",
    verdict: "GREEN",
    started: "2026-12-07T12:13:40Z",
    ended: "2026-12-07T12:49:57Z",
  });
  const parsed = parseNightlyReport("2026-12-07-dryrun.md", dryRunContent);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.verdict, "GREEN");
  assert.equal(parsed.endedAt, "2026-12-07T12:49:57Z");
  assert.equal(parsed.sha, "9c06ff3edda51ec5bcd3c02d6b3e630eea5f21d6");

  // Exact 26 h boundary: <= 26 h is fresh, 26 h + 1 s is stale
  const exact26hMs = Date.parse("2026-12-07T12:49:57Z") + 26 * 3600 * 1000;
  const freshAt26h = evaluateNightlyReports(
    [{ filename: "2026-12-07-dryrun.md", content: dryRunContent }],
    exact26hMs,
  );
  assert.equal(freshAt26h.ok, true);
  assert.equal(freshAt26h.status, "GREEN");

  const staleAt26hPlus1s = evaluateNightlyReports(
    [{ filename: "2026-12-07-dryrun.md", content: dryRunContent }],
    exact26hMs + 1000,
  );
  assert.equal(staleAt26hPlus1s.ok, false);
  assert.equal(staleAt26hPlus1s.status, "STALE");

  // RED nightly forces fallback even when fresh
  const redRes = evaluateNightlyReports(
    [{ filename: "2026-12-08.md", content: makeNightlyMd({ verdict: "RED (gate exit 1)" }) }],
    NOW_MS,
  );
  assert.equal(redRes.ok, false);
  assert.equal(redRes.status, "RED");
  assert.match(redRes.reason, /RED \(gate exit 1\)/);

  // Missing nightly forces fallback
  const missingRes = evaluateNightlyReports([], NOW_MS);
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.status, "MISSING");

  // Corrupt/unparseable newest file MUST fail closed instead of falling back to an older GREEN report
  const corruptLatest = evaluateNightlyReports(
    [
      { filename: "2026-12-07.md", content: makeNightlyMd({ date: "2026-12-07", ended: "2026-12-07T05:00:00Z" }) },
      { filename: "2026-12-08.md", content: "# Nightly full gate, 2026-12-08\n\ngarbled output\n" },
    ],
    NOW_MS,
  );
  assert.equal(corruptLatest.ok, false);
  assert.equal(corruptLatest.status, "UNPARSEABLE");

  // Non-nightly markdown files (e.g. README.md) are ignored
  const ignoresReadme = evaluateNightlyReports(
    [
      { filename: "README.md", content: "not a nightly" },
      { filename: "2026-12-08.md", content: makeNightlyMd() },
    ],
    NOW_MS,
  );
  assert.equal(ignoresReadme.ok, true);
});

test("census files take precedence over slow .real/.integration suffixes and fast tests are never slow", () => {
  assert.equal(isCensusTestFile("packages/daemon/test/message-pump-census.real.test.ts"), true);
  assert.equal(isSlowTestFile("packages/daemon/test/message-pump-census.real.test.ts"), false);

  assert.equal(isCensusTestFile("packages/daemon/test/route-db-reads-census.test.ts"), true);
  assert.equal(isSlowTestFile("packages/daemon/test/route-db-reads-census.test.ts"), false);

  assert.equal(isSlowTestFile("packages/daemon/test/message-pump-crash.real.test.ts"), true);
  assert.equal(isSlowTestFile("packages/daemon/test/seat-stop-cli.integration.test.ts"), true);
  assert.equal(isSlowTestFile("packages/daemon/test/message-pump.test.ts"), false);
});

test("selectGatePlan narrows only slow non-census files via import graph and changed identifiers, and prints NOT RUN with reasons", () => {
  const fileSources = new Map([
    ["packages/daemon/src/domain/widget-core.ts", 'export function computeWidgetScore(n: number) { return n + 1; }\n'],
    ["packages/daemon/src/domain/widget-caller.ts", 'import { computeWidgetScore } from "./widget-core.js";\nexport const runWidget = () => computeWidgetScore(1);\n'],
    ["packages/daemon/test/widget-transitive.real.test.ts", 'import { runWidget } from "../src/domain/widget-caller.js";\nconsole.log(runWidget);\n'],
    ["packages/daemon/test/widget-grep.integration.test.ts", '// invokes CLI that prints computeWidgetScore output\n'],
    ["packages/daemon/test/widget-direct.real.test.ts", '// directly edited slow test\n'],
    ["packages/daemon/test/unrelated-heavy.real.test.ts", 'import { somethingElse } from "../src/domain/other.js";\nconsole.log(somethingElse);\n'],
    ["packages/daemon/test/message-pump-census.real.test.ts", '// unrelated census with .real.test.ts suffix — MUST STAY KEPT\n'],
    ["packages/daemon/test/unrelated-fast.test.ts", '// fast unit test — MUST STAY KEPT\n'],
    ["packages/daemon/src/domain/other.ts", 'export const somethingElse = 42;\n'],
    ["packages/cli/test/cli-unrelated.real.test.ts", '// unrelated cli real test\n'],
    ["packages/tui/test/tui-unrelated.real.test.ts", '// unrelated tui real test\n'],
  ]);

  /**
   * @param {string} fromFile
   * @param {string} spec
   */
  const resolveImport = (fromFile, spec) => {
    if (fromFile === "packages/daemon/test/widget-transitive.real.test.ts" && spec === "../src/domain/widget-caller.js") {
      return "packages/daemon/src/domain/widget-caller.ts";
    }
    if (fromFile === "packages/daemon/src/domain/widget-caller.ts" && spec === "./widget-core.js") {
      return "packages/daemon/src/domain/widget-core.ts";
    }
    if (fromFile === "packages/daemon/test/unrelated-heavy.real.test.ts" && spec === "../src/domain/other.js") {
      return "packages/daemon/src/domain/other.ts";
    }
    return null;
  };

  const diffText = [
    "diff --git a/packages/daemon/src/domain/widget-core.ts b/packages/daemon/src/domain/widget-core.ts",
    "@@ -1 +1 @@",
    "-export function computeWidgetScore(n: number) { return n; }",
    "+export function computeWidgetScore(n: number) { return n + 1; }",
  ].join("\n");

  const plan = selectGatePlan({
    baseRef: "0d8a20f5e",
    headRef: "111111111",
    changedFiles: [
      "packages/daemon/src/domain/widget-core.ts",
      "packages/daemon/test/widget-direct.real.test.ts",
    ],
    diffText,
    packageTests: {
      daemon: [
        "packages/daemon/test/widget-transitive.real.test.ts",
        "packages/daemon/test/widget-grep.integration.test.ts",
        "packages/daemon/test/widget-direct.real.test.ts",
        "packages/daemon/test/unrelated-heavy.real.test.ts",
        "packages/daemon/test/message-pump-census.real.test.ts",
        "packages/daemon/test/unrelated-fast.test.ts",
      ],
      cli: ["packages/cli/test/cli-unrelated.real.test.ts"],
      tui: ["packages/tui/test/tui-unrelated.real.test.ts"],
    },
    fileSources,
    resolveImport,
    nightlyEntries: [{ filename: "2026-12-08.md", content: makeNightlyMd() }],
    nowMs: NOW_MS,
  });

  assert.equal(plan.mode, "reach-only");
  assert.deepEqual(plan.fallbackReasons, []);
  assert.equal(plan.packages.daemon.censusCount, 1);
  assert.equal(plan.packages.daemon.fastCount, 1);
  assert.deepEqual(
    plan.packages.daemon.selectedSlow.map((s) => s.pkgRel),
    [
      "test/widget-direct.real.test.ts",
      "test/widget-grep.integration.test.ts",
      "test/widget-transitive.real.test.ts",
    ],
  );
  assert.deepEqual(
    plan.packages.daemon.excludedSlow.map((s) => s.pkgRel),
    ["test/unrelated-heavy.real.test.ts"],
  );
  // Census file with .real.test.ts suffix MUST NOT appear in excludedSlow
  assert.ok(!plan.packages.daemon.excludedSlow.some((s) => s.pkgRel.includes("census")));

  const report = formatSelectionReport(plan);
  assert.match(report, /mode=reach-only/);
  assert.match(report, /SELECTED slow/);
  assert.match(report, /NOT RUN/);
  assert.match(report, /test\/unrelated-heavy\.real\.test\.ts/);
  assert.match(report, /does not reach diff/);

  assert.deepEqual(buildVitestArgs(6, []), ["vitest", "run", "--maxWorkers=6"]);
  assert.deepEqual(buildVitestArgs(6, ["test/unrelated-heavy.real.test.ts"]), [
    "vitest",
    "run",
    "--maxWorkers=6",
    "--exclude",
    "test/unrelated-heavy.real.test.ts",
  ]);
});

test("selectGatePlan falls back to full suite on shared artery, red/stale nightly, or empty diff", () => {
  const baseInput = {
    baseRef: "0d8a20f5e",
    headRef: "111111111",
    changedFiles: ["packages/daemon/src/domain/widget-core.ts"],
    diffText: "+export function fooBar() {}",
    packageTests: {
      daemon: ["packages/daemon/test/unrelated.real.test.ts"],
      cli: [],
      tui: [],
    },
    fileSources: new Map([["packages/daemon/test/unrelated.real.test.ts", "// none"]]),
    resolveImport: () => null,
    nightlyEntries: [{ filename: "2026-12-08.md", content: makeNightlyMd() }],
    nowMs: NOW_MS,
  };

  // Shared artery hit -> full suite
  const arteryPlan = selectGatePlan({
    ...baseInput,
    changedFiles: ["packages/daemon/src/domain/event-bus.ts"],
  });
  assert.equal(arteryPlan.mode, "full");
  assert.ok(arteryPlan.fallbackReasons.some((r) => r.includes("event-bus")));
  assert.deepEqual(arteryPlan.packages.daemon.excludedSlow, []);

  // Red nightly -> full suite
  const redPlan = selectGatePlan({
    ...baseInput,
    nightlyEntries: [{ filename: "2026-12-08.md", content: makeNightlyMd({ verdict: "RED (gate exit 1)" }) }],
  });
  assert.equal(redPlan.mode, "full");
  assert.ok(redPlan.fallbackReasons.some((r) => r.includes("nightly RED")));
  assert.deepEqual(redPlan.packages.daemon.excludedSlow, []);

  // Stale nightly (>26 h) -> full suite
  const stalePlan = selectGatePlan({
    ...baseInput,
    nightlyEntries: [{ filename: "2026-12-06.md", content: makeNightlyMd({ date: "2026-12-06", ended: "2026-12-06T00:00:00Z" }) }],
  });
  assert.equal(stalePlan.mode, "full");
  assert.ok(stalePlan.fallbackReasons.some((r) => r.includes("nightly STALE")));
  assert.deepEqual(stalePlan.packages.daemon.excludedSlow, []);

  // Empty changedFiles -> fail closed to full suite
  const emptyPlan = selectGatePlan({ ...baseInput, changedFiles: [] });
  assert.equal(emptyPlan.mode, "full");
  assert.ok(emptyPlan.fallbackReasons.some((r) => r.includes("no changed files")));
});

test("selectGatePlan catches selector errors (throwing resolveImport, throwing fileSources, malformed diffText) and falls back to full suite with zero exclusions (qlw7 F1)", () => {
  const baseInput = {
    baseRef: "0d8a20f5e",
    headRef: "111111111",
    changedFiles: ["packages/daemon/src/domain/widget-core.ts"],
    diffText: "+export function fooBar() {}",
    packageTests: {
      daemon: ["packages/daemon/test/unrelated-a.real.test.ts"],
      cli: ["packages/cli/test/unrelated-b.real.test.ts"],
      tui: ["packages/tui/test/unrelated-c.real.test.ts"],
    },
    fileSources: new Map([
      ["packages/daemon/test/unrelated-a.real.test.ts", 'import { x } from "./a.js";\n'],
      ["packages/cli/test/unrelated-b.real.test.ts", 'import { y } from "./b.js";\n'],
      ["packages/tui/test/unrelated-c.real.test.ts", "// none\n"],
    ]),
    resolveImport: () => null,
    nightlyEntries: [{ filename: "2026-12-08.md", content: makeNightlyMd() }],
    nowMs: NOW_MS,
  };

  // 1. resolveImport throws on the 2nd package (after daemon already excluded one file):
  //    must catch and return a full-suite plan with excludedSlow=[] across ALL 3 packages.
  const throwingResolvePlan = selectGatePlan({
    ...baseInput,
    resolveImport: (fromFile) => {
      if (fromFile === "packages/cli/test/unrelated-b.real.test.ts") {
        throw new Error("boom: import-graph failure");
      }
      return null;
    },
  });
  assert.equal(throwingResolvePlan.mode, "full");
  assert.ok(throwingResolvePlan.fallbackReasons.some((r) => r.includes("selector error: boom: import-graph failure")));
  assert.deepEqual(throwingResolvePlan.packages.daemon.excludedSlow, []);
  assert.deepEqual(throwingResolvePlan.packages.cli.excludedSlow, []);
  assert.deepEqual(throwingResolvePlan.packages.tui.excludedSlow, []);
  assert.equal(throwingResolvePlan.packages.daemon.selectedSlow.length, 1);
  assert.equal(throwingResolvePlan.packages.cli.selectedSlow.length, 1);
  assert.equal(throwingResolvePlan.packages.tui.selectedSlow.length, 1);

  // 2. fileSources.get throws -> full suite, zero exclusions
  const throwingSourcePlan = selectGatePlan({
    ...baseInput,
    fileSources: {
      get() {
        throw new Error("boom: unreadable source");
      },
    },
  });
  assert.equal(throwingSourcePlan.mode, "full");
  assert.ok(throwingSourcePlan.fallbackReasons.some((r) => r.includes("selector error: boom: unreadable source")));
  assert.deepEqual(throwingSourcePlan.packages.daemon.excludedSlow, []);
  assert.deepEqual(throwingSourcePlan.packages.cli.excludedSlow, []);
  assert.deepEqual(throwingSourcePlan.packages.tui.excludedSlow, []);

  // 3. Malformed (non-string) diffText -> full suite, zero exclusions
  const badDiffPlan = selectGatePlan({
    ...baseInput,
    diffText: JSON.parse('{"not":"a string"}'),
  });
  assert.equal(badDiffPlan.mode, "full");
  assert.ok(badDiffPlan.fallbackReasons.some((r) => r.includes("selector error: diffText must be a string")));
  assert.deepEqual(badDiffPlan.packages.daemon.excludedSlow, []);
});

test("extractImportSpecifiers and extractChangedIdentifiers handle ESM imports, dynamic imports, and route/symbol diffs", () => {
  const specs = extractImportSpecifiers([
    'import { a } from "./alpha.js";',
    'export * from "../beta.js";',
    'const c = await import("@openrig/daemon/shared-docs-root");',
    '// import { ignored } from "./commented.js";',
    '/* import { alsoIgnored } from "./block.js"; */',
  ].join("\n"));
  assert.deepEqual(specs, ["./alpha.js", "../beta.js", "@openrig/daemon/shared-docs-root"]);

  const idents = extractChangedIdentifiers([
    "+export function printHumanHealthRefusal(status) {",
    '+  const route = "/api/v1/healthz";',
    "+  return status;",
    "+}",
  ].join("\n"));
  assert.ok(idents.includes("printHumanHealthRefusal"));
  assert.ok(idents.includes("/api/v1/healthz"));
  assert.ok(!idents.includes("return"));
  assert.ok(!idents.includes("const"));
});

test("gate-selector CLI selects reaching slow tests in a real fixture git repo and writes JSON output", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-qlw7-cli-"));
  try {
    const wt = join(root, "wt");
    const nightlyDir = join(root, "nightly");
    const jsonOut = join(root, "selection.json");
    mkdirSync(join(wt, "packages", "daemon", "src", "domain"), { recursive: true });
    mkdirSync(join(wt, "packages", "daemon", "test"), { recursive: true });
    mkdirSync(join(wt, "packages", "cli", "test"), { recursive: true });
    mkdirSync(join(wt, "packages", "tui", "test"), { recursive: true });
    mkdirSync(nightlyDir, { recursive: true });

    writeFileSync(join(wt, "packages", "daemon", "src", "domain", "leaf.ts"), "export function leafAction() { return 1; }\n");
    writeFileSync(join(wt, "packages", "daemon", "src", "domain", "other.ts"), "export function otherAction() { return 2; }\n");
    writeFileSync(join(wt, "packages", "daemon", "test", "leaf-reach.real.test.ts"), 'import { leafAction } from "../src/domain/leaf.js";\nconsole.log(leafAction);\n');
    writeFileSync(join(wt, "packages", "daemon", "test", "other-skip.real.test.ts"), 'import { otherAction } from "../src/domain/other.js";\nconsole.log(otherAction);\n');
    writeFileSync(join(wt, "packages", "daemon", "test", "keep-census.real.test.ts"), "// census\n");
    writeFileSync(join(wt, "packages", "daemon", "test", "fast.test.ts"), "// fast\n");
    writeFileSync(join(nightlyDir, "2026-12-08.md"), makeNightlyMd());

    execFileSync("git", ["init", "-q"], { env: hermeticGitEnv(), cwd: wt });
    execFileSync("git", ["config", "user.email", "test@example.com"], { env: hermeticGitEnv(), cwd: wt });
    execFileSync("git", ["config", "user.name", "Test"], { env: hermeticGitEnv(), cwd: wt });
    execFileSync("git", ["add", "-A"], { env: hermeticGitEnv(), cwd: wt });
    execFileSync("git", ["commit", "-q", "-m", "base"], { env: hermeticGitEnv(), cwd: wt });
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { env: hermeticGitEnv(), cwd: wt, encoding: "utf8" }).trim();

    writeFileSync(join(wt, "packages", "daemon", "src", "domain", "leaf.ts"), "export function leafAction() { return 42; }\n");
    execFileSync("git", ["add", "-A"], { env: hermeticGitEnv(), cwd: wt });
    execFileSync("git", ["commit", "-q", "-m", "change leaf"], { env: hermeticGitEnv(), cwd: wt });

    const res = spawnSync(
      process.execPath,
      [SELECTOR_CLI, "--worktree", wt, "--base", baseSha, "--nightly-dir", nightlyDir, "--now", NOW_ISO, "--json-out", jsonOut],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /mode=reach-only/);
    assert.match(res.stdout, /NOT RUN/);
    assert.match(res.stdout, /test\/other-skip\.real\.test\.ts/);

    const plan = JSON.parse(readFileSync(jsonOut, "utf8"));
    assert.equal(plan.mode, "reach-only");
    assert.deepEqual(plan.packages.daemon.selectedSlow.map(/** @param {{ pkgRel: string }} s */ (s) => s.pkgRel), ["test/leaf-reach.real.test.ts"]);
    assert.deepEqual(plan.packages.daemon.excludedSlow.map(/** @param {{ pkgRel: string }} s */ (s) => s.pkgRel), ["test/other-skip.real.test.ts"]);

    // Editing a dynamic package.json "bin" entry target outside static filenames triggers full fallback through gate-selector.mjs.
    writeFileSync(
      join(wt, "packages", "cli", "package.json"),
      JSON.stringify({ name: "@openrig/cli", bin: { custom: "dist/custom-entry.js" } }),
    );
    mkdirSync(join(wt, "packages", "cli", "src"), { recursive: true });
    writeFileSync(join(wt, "packages", "cli", "src", "custom-entry.ts"), "export const v = 1;\n");
    execFileSync("git", ["add", "-A"], { env: hermeticGitEnv(), cwd: wt });
    execFileSync("git", ["commit", "-q", "-m", "add custom bin"], { env: hermeticGitEnv(), cwd: wt });
    const binBaseSha = execFileSync("git", ["rev-parse", "HEAD"], { env: hermeticGitEnv(), cwd: wt, encoding: "utf8" }).trim();
    writeFileSync(join(wt, "packages", "cli", "src", "custom-entry.ts"), "export const v = 2;\n");
    execFileSync("git", ["add", "-A"], { env: hermeticGitEnv(), cwd: wt });
    execFileSync("git", ["commit", "-q", "-m", "edit custom bin"], { env: hermeticGitEnv(), cwd: wt });
    const resBin = spawnSync(
      process.execPath,
      [SELECTOR_CLI, "--worktree", wt, "--base", binBaseSha, "--nightly-dir", nightlyDir, "--now", NOW_ISO, "--json-out", jsonOut],
      { encoding: "utf8" },
    );
    assert.equal(resBin.status, 0, resBin.stdout + resBin.stderr);
    const binPlan = JSON.parse(readFileSync(jsonOut, "utf8"));
    assert.equal(binPlan.mode, "full");
    assert.ok(binPlan.arteryHits.some(/** @param {{ file: string }} h */ (h) => h.file === "packages/cli/src/custom-entry.ts"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SAFE_STATIC_EXTERNAL_IMPORTS allowlist and detectDynamicReachIndicator reject I/O, process-capable, and unknown externals plus eval/Function/runners while keeping pure no-I/O helpers clean (w0jx7 R161 + R169)", () => {
  assert.ok(Array.isArray(SAFE_STATIC_EXTERNAL_IMPORTS) && SAFE_STATIC_EXTERNAL_IMPORTS.length > 0);
  for (const allowed of ["vitest", "node:test", "node:assert", "node:assert/strict", "node:path", "node:url", "node:crypto", "node:util"]) {
    assert.equal(isAllowedExternalImport(allowed), true, `expected allowlisted: ${allowed}`);
  }
  for (const rejected of [
    "node:fs", "fs", "node:fs/promises", "fs/promises", "node:os", "os",
    "node:net", "net", "node:http", "http", "node:http2", "node:https", "https", "node:dgram", "dgram",
    "node:child_process", "child_process", "node:worker_threads", "worker_threads",
    "node:vm", "vm", "node:module", "module", "node:inspector", "inspector", "node:process", "process",
    "shelljs", "execa", "zx", "better-sqlite3", "unknown-runner-pkg",
  ]) {
    assert.equal(isAllowedExternalImport(rejected), false, `expected rejected by allowlist: ${rejected}`);
  }
  assert.equal(detectDynamicReachIndicator('const m = /foo/.exec("foo"); const evaluate = (x) => x + 1; db.exec("SELECT 1");'), null);
  assert.equal(detectDynamicReachIndicator("const r = process.execPath;"), "node-or-tsx-exec");
  assert.equal(detectDynamicReachIndicator('const m = process.getBuiltinModule("node:fs");'), "dynamic-module-load");
  assert.equal(detectDynamicReachIndicator('const deny = ["awk", "eval", "sudo"]; const fish = `if eval foo; end`;'), null);
  assert.equal(detectDynamicReachIndicator('const s = `${eval("1")}`;'), "dynamic-eval");
  assert.equal(detectDynamicReachIndicator('const cmd = "tsx";'), "node-or-tsx-exec");
  assert.equal(detectDynamicReachIndicator('const cli = join(root, "dist", "index.js");'), "built-dist-or-cli");
  assert.equal(detectDynamicReachIndicator('const cli = "bin/rig";'), "built-dist-or-cli");
  assert.equal(detectDynamicReachIndicator("async function f(p) { return import(p); }"), "dynamic-import");
  assert.equal(detectDynamicReachIndicator("function f(p) { return require(p); }"), "dynamic-require");
  assert.equal(detectDynamicReachIndicator('const fn = new Function("return 1");'), "dynamic-eval");
  assert.equal(detectDynamicReachIndicator('const fn = Function("return 1");'), "dynamic-eval");
  assert.equal(detectDynamicReachIndicator('const x = eval("1");'), "dynamic-eval");
  assert.equal(detectDynamicReachIndicator('const x = (0, eval)("1");'), "dynamic-eval");
  assert.equal(detectDynamicReachIndicator('const x = globalThis.eval("1");'), "dynamic-eval");
  assert.equal(detectDynamicReachIndicator('const x = globalThis["eval"]("1");'), "dynamic-eval");
  assert.equal(detectDynamicReachIndicator('const fn = (() => {}).constructor("return 1");'), "dynamic-eval");
  // Multiline static imports are extracted while non-import string literals containing "from '...'" are ignored
  assert.deepEqual(
    extractImportSpecifiers([
      'import {\n  a,\n  b as c,\n} from "../src/domain/changed.js";',
      'import def, {\n  x,\n} from "shelljs";',
      'export const msg = "copied from \'not-an-import\'";',
    ].join("\n")),
    ["../src/domain/changed.js", "shelljs"],
  );
  // Single-line comment containing `/*` (e.g. glob/route docs) MUST NOT swallow subsequent imports or spawn calls
  const globCommentSrc = [
    "// Tests /api/files/* endpoints",
    'import shell from "shelljs";',
    'const r = spawnSync(process.execPath, ["runner.mjs"]);',
    "/** helper doc */",
    "console.log(shell, r);",
  ].join("\n");
  assert.deepEqual(extractImportSpecifiers(globCommentSrc), ["shelljs"]);
  assert.equal(detectDynamicReachIndicator(globCommentSrc), "process-spawn-call");
  // Vitest vi loader calls: string literals become import edges; non-literals & bracket access flag vi-loader-dynamic
  assert.deepEqual(
    extractVitestLoaderCalls('import { vi as v } from "vitest"; v.importActual<Record<string, () => void>>("../src/a.js"); v.mock("../src/b.js", () => ({}));'),
    { literalSpecifiers: ["../src/a.js", "../src/b.js"], hasDynamicTarget: false },
  );
  assert.equal(extractVitestLoaderCalls('import { vi } from "vitest"; vi.importActual(target);').hasDynamicTarget, true);
  assert.equal(extractVitestLoaderCalls('import { vi } from "vitest"; vi["mock"]("../src/a.js");').hasDynamicTarget, true);
  assert.deepEqual(
    extractVitestLoaderCalls('import { vi } from "vitest"; const spy = vi.fn(); spy.mock.calls.length;'),
    { literalSpecifiers: [], hasDynamicTarget: false },
  );
  // @gate-subprocess-targets parser (workspaces-qfr4f)
  assert.deepEqual(parseSubprocessTargetDeclaration('import { x } from "./a.js";'), {
    present: false,
    valid: false,
    none: false,
    targets: [],
    error: null,
  });
  assert.deepEqual(parseSubprocessTargetDeclaration("// @gate-subprocess-targets: none\n"), {
    present: true,
    valid: true,
    none: true,
    targets: [],
    error: null,
  });
  assert.deepEqual(
    parseSubprocessTargetDeclaration(
      "// @gate-subprocess-targets: packages/daemon/src/adapters/pi-runner.ts, packages/cli/src/bin-wrapper.ts\n",
    ),
    {
      present: true,
      valid: true,
      none: false,
      targets: ["packages/cli/src/bin-wrapper.ts", "packages/daemon/src/adapters/pi-runner.ts"],
      error: null,
    },
  );
  assert.equal(parseSubprocessTargetDeclaration("// @gate-subprocess-targets:\n").valid, false);
  assert.equal(parseSubprocessTargetDeclaration("// @gate-subprocess-targets: none, packages/cli/src/index.ts\n").valid, false);
  assert.equal(parseSubprocessTargetDeclaration("// @gate-subprocess-targets: ../escape.ts\n").valid, false);
});
