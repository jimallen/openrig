// workspaces-qfr4f (R187): census pinning that a `@gate-subprocess-targets`
// declaration may only skip a slow test file when the static spawn-target
// deriver can derive all executed targets through the helper closure AND the
// declaration covers them all; any slow test whose spawn targets cannot be
// derived statically gets no skip declaration and RUNS unconditionally.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  classifyDynamicReachIndicators,
  createGateAnalysisCache,
  deriveSubprocessTargetsForFile,
  isSlowTestFile,
  parseSubprocessTargetDeclaration,
  selectGatePlan,
  type GateAnalysisCache,
} from "../../../scripts/gate-selector-core.mjs";
import { collectPackageTests, makeRepoImportResolver } from "../../../scripts/gate-selector.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../../", import.meta.url)));

function readStringField(obj: unknown, key: string): string | null {
  if (typeof obj !== "object" || obj === null) return null;
  for (const [k, v] of Object.entries(obj)) {
    if (k === key && typeof v === "string") return v;
  }
  return null;
}

function buildWorkspaceExports(worktree: string): Map<string, string> {
  const exportsMap: Map<string, string> = new Map();
  for (const pkg of ["daemon", "cli", "tui"]) {
    const pkgJsonPath = join(worktree, "packages", pkg, "package.json");
    if (!existsSync(pkgJsonPath)) continue;
    const raw: unknown = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    if (typeof raw !== "object" || raw === null) continue;
    const name = readStringField(raw, "name");
    if (!name) continue;
    exportsMap.set(name, `packages/${pkg}/src/index.ts`);
    const exp = "exports" in raw && typeof raw.exports === "object" && raw.exports !== null ? raw.exports : null;
    if (!exp) continue;
    for (const [sub, target] of Object.entries(exp)) {
      const rawTarget =
        typeof target === "string"
          ? target
          : readStringField(target, "import") ?? readStringField(target, "default");
      if (!rawTarget) continue;
      const mapped = rawTarget.replace(/^\.\/dist\//, `packages/${pkg}/src/`).replace(/\.js$/, ".ts");
      const spec = sub === "." ? name : `${name}/${sub.replace(/^\.\//, "")}`;
      exportsMap.set(spec, mapped);
    }
  }
  return exportsMap;
}

interface SlowAuditReport {
  readonly slowCount: number;
  readonly declaredCount: number;
  readonly underivableCount: number;
  readonly excludedCount: number;
  readonly invalidDecls: string[];
  readonly unresolvedTargets: string[];
  readonly missingDerivedTargets: string[];
  readonly underivableWithDecl: string[];
  readonly undeclaredSkippedTests: string[];
  readonly selectedReasons: Map<string, string>;
}

function auditSlowSubprocessDeclarations(
  slowByPkg: Record<"daemon" | "cli" | "tui", string[]>,
  readSource: (relPath: string) => string,
  resolveImport: (fromFile: string, spec: string) => string | null,
  sharedCache?: GateAnalysisCache,
): SlowAuditReport {
  const analysisCache = sharedCache ?? createGateAnalysisCache();
  const allSlow = [...slowByPkg.daemon, ...slowByPkg.cli, ...slowByPkg.tui];
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const unrelatedPlan = selectGatePlan({
    baseRef: "a".repeat(40),
    headRef: "b".repeat(40),
    changedFiles: ["packages/daemon/src/domain/__qfr4f_synthetic_unrelated__.ts"],
    diffText:
      "diff --git a/packages/daemon/src/domain/__qfr4f_synthetic_unrelated__.ts b/packages/daemon/src/domain/__qfr4f_synthetic_unrelated__.ts\n+export const _qfr4fUnrelated = 1;\n",
    packageTests: slowByPkg,
    fileSources: { get: readSource },
    resolveImport,
    nightlyEntries: [
      {
        filename: "2026-12-18.md",
        content: `# Nightly\n\n- **Verdict: GREEN**\n- Started ${nowIso}, ended ${nowIso}, wall 10s (0 min)\n`,
      },
    ],
    nowMs: Date.now(),
    analysisCache,
  });
  expect(unrelatedPlan.mode).toBe("reach-only");

  const excludedSet: Set<string> = new Set();
  const selectedReasons: Map<string, string> = new Map();
  for (const pkg of ["daemon", "cli", "tui"] as const) {
    for (const item of unrelatedPlan.packages[pkg].excludedSlow) {
      excludedSet.add(`packages/${pkg}/${item.pkgRel}`);
    }
    for (const item of unrelatedPlan.packages[pkg].selectedSlow) {
      selectedReasons.set(`packages/${pkg}/${item.pkgRel}`, item.reason);
    }
  }

  const invalidDecls: string[] = [];
  const unresolvedTargets: string[] = [];
  const missingDerivedTargets: string[] = [];
  const underivableWithDecl: string[] = [];
  const undeclaredSkippedTests: string[] = [];
  let declaredCount = 0;
  let underivableCount = 0;

  for (const sf of allSlow) {
    const src = readSource(sf);
    const decl = parseSubprocessTargetDeclaration(src);
    const derived = deriveSubprocessTargetsForFile(sf, { get: readSource }, resolveImport, analysisCache);
    if (derived.underivable.length > 0) underivableCount += 1;

    if (decl.present) {
      declaredCount += 1;
      if (!decl.valid) {
        invalidDecls.push(`${sf}: ${String(decl.error)}`);
        continue;
      }
      const resolvedDeclared: Set<string> = new Set();
      for (const target of decl.targets) {
        const resolved = resolveImport(sf, target);
        if (!resolved) {
          unresolvedTargets.push(`${sf} -> ${target}`);
        } else {
          resolvedDeclared.add(resolved);
        }
      }
      if (derived.underivable.length > 0) {
        underivableWithDecl.push(`${sf} (${derived.underivable.join(", ")})`);
      }
      const missing = derived.targets.filter((t) => !resolvedDeclared.has(t));
      if (missing.length > 0) {
        missingDerivedTargets.push(`${sf}: missing ${missing.join(", ")}`);
      }
    } else {
      const ind = classifyDynamicReachIndicators(src);
      if ((ind.subprocess || ind.hard || derived.underivable.length > 0 || derived.targets.length > 0) && excludedSet.has(sf)) {
        undeclaredSkippedTests.push(`${sf} (${String(ind.subprocess ?? ind.hard ?? derived.underivable[0] ?? derived.targets[0])})`);
      }
    }
  }

  return {
    slowCount: allSlow.length,
    declaredCount,
    underivableCount,
    excludedCount: excludedSet.size,
    invalidDecls,
    unresolvedTargets,
    missingDerivedTargets,
    underivableWithDecl,
    undeclaredSkippedTests,
    selectedReasons,
  };
}

describe("reach-only gate subprocess target declarations census (workspaces-qfr4f)", () => {
  const pkgTests = collectPackageTests(REPO_ROOT);
  const exportsMap = buildWorkspaceExports(REPO_ROOT);
  const resolveImport = makeRepoImportResolver(REPO_ROOT, exportsMap);
  const sourceCache: Map<string, string> = new Map();
  const readCached = (relPath: string): string => {
    const hit = sourceCache.get(relPath);
    if (hit !== undefined) return hit;
    const abs = join(REPO_ROOT, relPath);
    const text = existsSync(abs) && statSync(abs).isFile() ? readFileSync(abs, "utf8") : "";
    sourceCache.set(relPath, text);
    return text;
  };
  const slowByPkg: Record<"daemon" | "cli" | "tui", string[]> = {
    daemon: pkgTests.daemon.filter((f) => isSlowTestFile(f)),
    cli: pkgTests.cli.filter((f) => isSlowTestFile(f)),
    tui: pkgTests.tui.filter((f) => isSlowTestFile(f)),
  };
  const suiteCache = createGateAnalysisCache();

  it("every declared slow test covers all statically derived spawn targets and underivable slow tests RUN unconditionally", () => {
    const report = auditSlowSubprocessDeclarations(slowByPkg, readCached, resolveImport, suiteCache);

    expect(report.slowCount, "positive control: slow test population must be non-trivial").toBeGreaterThanOrEqual(90);
    expect(report.invalidDecls, "malformed @gate-subprocess-targets declarations").toEqual([]);
    expect(report.unresolvedTargets, "declared @gate-subprocess-targets that do not resolve to a repo file").toEqual([]);
    expect(
      report.missingDerivedTargets,
      "slow tests whose @gate-subprocess-targets omits statically derived executed targets",
    ).toEqual([]);
    expect(
      report.underivableWithDecl,
      "slow tests with underivable spawn targets must not carry skip-claiming declarations",
    ).toEqual([]);
    expect(
      report.undeclaredSkippedTests,
      "undeclared or underivable subprocess-spawning slow tests that were NOT kept RUN unconditionally",
    ).toEqual([]);
    expect(report.declaredCount, "positive control: statically derivable slow tests carry explicit declarations").toBeGreaterThanOrEqual(2);
    expect(report.underivableCount, "positive control: dynamic-spawn slow tests remain honestly underivable and RUN").toBeGreaterThanOrEqual(90);
    expect(report.excludedCount, "positive control: reach-only skips unrelated declared slow tests").toBeGreaterThanOrEqual(2);
  });

  it("catches all three R187 reviewer mutants (wrong none, omitted target, missing path), underivable override, and F1 activity-relay reach", () => {
    const testCache = suiteCache;
    const withOverride = (file: string, nextContent: string) => (relPath: string): string =>
      relPath === file ? nextContent : readCached(relPath);

    const syntheticFile = "packages/daemon/test/synthetic-r187-probe.real.test.ts";
    const portProbe = "packages/daemon/test/helpers/test-port-probe.mjs";
    const syntheticRelay = "packages/daemon/src/adapters/r187-synthetic-relay.cjs";
    const syntheticBody = [
      "import { spawnSync } from 'node:child_process';",
      `spawnSync(process.execPath, ['${portProbe}', '8080']);`,
      `spawnSync(process.execPath, ['${syntheticRelay}']);`,
    ].join("\n");
    const withSynthetic = (nextContent: string) => (relPath: string): string =>
      relPath === syntheticFile
        ? nextContent
        : relPath === syntheticRelay
          ? "module.exports = 1;\n"
          : readCached(relPath);
    const resolveWithSynthetic = (from: string, spec: string): string | null =>
      spec === syntheticRelay ? syntheticRelay : resolveImport(from, spec);

    // Mutant 1 (R187 F2): wrong `none` on a statically derivable slow test
    const m1 = auditSlowSubprocessDeclarations(
      { daemon: [syntheticFile], cli: [], tui: [] },
      withSynthetic(`// @gate-subprocess-targets: none\n${syntheticBody}\n`),
      resolveWithSynthetic,
      testCache,
    );
    expect(m1.missingDerivedTargets).toEqual([
      `${syntheticFile}: missing ${syntheticRelay}, ${portProbe}`,
    ]);
    expect(m1.selectedReasons.get(syntheticFile) ?? "").toMatch(/incomplete-subprocess-declaration:/);

    // Mutant 2 (R187 F2): omitted executed target (`r187-synthetic-relay.cjs`)
    const m2 = auditSlowSubprocessDeclarations(
      { daemon: [syntheticFile], cli: [], tui: [] },
      withSynthetic(`// @gate-subprocess-targets: ${portProbe}\n${syntheticBody}\n`),
      resolveWithSynthetic,
      testCache,
    );
    expect(m2.missingDerivedTargets).toEqual([
      `${syntheticFile}: missing ${syntheticRelay}`,
    ]);
    expect(m2.selectedReasons.get(syntheticFile) ?? "").toMatch(/incomplete-subprocess-declaration:/);

    // Mutant 3 (R187 F2): missing/nonexistent path
    const m3 = auditSlowSubprocessDeclarations(
      { daemon: [syntheticFile], cli: [], tui: [] },
      withSynthetic(`// @gate-subprocess-targets: packages/daemon/src/nonexistent-r187-target.ts\n${syntheticBody}\n`),
      resolveWithSynthetic,
      testCache,
    );
    expect(m3.unresolvedTargets).toEqual([`${syntheticFile} -> packages/daemon/src/nonexistent-r187-target.ts`]);
    expect(m3.selectedReasons.get(syntheticFile) ?? "").toMatch(/unresolved-subprocess-target:/);

    // Mutant 4 (R187 CoS principle + R189 class fail-closed): adding `@gate-subprocess-targets` to
    // underivable real tests (`sh -c`, `createRequire`+`esbuild`, `promisify(execFile)`) still fails closed
    const shFile = "packages/daemon/test/restore-own-row-cli.integration.test.ts";
    const shWithDecl = `// @gate-subprocess-targets: none\n${readCached(shFile)}`;
    const m4 = auditSlowSubprocessDeclarations(
      { daemon: [shFile], cli: [], tui: [] },
      withOverride(shFile, shWithDecl),
      resolveImport,
      testCache,
    );
    expect(m4.underivableWithDecl.length).toBe(1);
    expect(m4.selectedReasons.get(shFile) ?? "").toMatch(/underivable-subprocess-target:/);

    const whoamiFile = "packages/cli/test/whoami-hc-identity.real.test.ts";
    const whoamiWithDecl = `// @gate-subprocess-targets: packages/cli/src/commands/whoami.ts\n${readCached(whoamiFile)}`;
    const m4b = auditSlowSubprocessDeclarations(
      { daemon: [], cli: [whoamiFile], tui: [] },
      withOverride(whoamiFile, whoamiWithDecl),
      resolveImport,
      testCache,
    );
    expect(m4b.underivableWithDecl.length).toBe(1);
    expect(m4b.selectedReasons.get(whoamiFile) ?? "").toMatch(/underivable-subprocess-target:/);

    const rvFile = "packages/daemon/test/runtime-verifier.hc.real.test.ts";
    const rvWithDecl = `// @gate-subprocess-targets: none\n${readCached(rvFile)}`;
    const m4c = auditSlowSubprocessDeclarations(
      { daemon: [rvFile], cli: [], tui: [] },
      withOverride(rvFile, rvWithDecl),
      resolveImport,
      testCache,
    );
    expect(m4c.underivableWithDecl.length).toBe(1);
    expect(m4c.selectedReasons.get(rvFile) ?? "").toMatch(/underivable-subprocess-target:/);

    // F1 regression pin: changing ONLY the declared relay target selects the declaring slow test
    // by import-graph, and real delivery-review tests stay RUN unconditionally when activity-relay.cjs changes
    const secFile = "packages/daemon/test/delivery-review-security.real.test.ts";
    const deliveryFile = "packages/daemon/test/delivery-review.real.test.ts";
    const completeSynthetic = `// @gate-subprocess-targets: ${syntheticRelay}, ${portProbe}\n${syntheticBody}\n`;
    const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    const relayPlan = selectGatePlan({
      baseRef: "a".repeat(40),
      headRef: "b".repeat(40),
      changedFiles: [syntheticRelay],
      diffText: `diff --git a/${syntheticRelay} b/${syntheticRelay}\n+const _r187Pin = 1;\n`,
      packageTests: { daemon: [syntheticFile, secFile, deliveryFile], cli: [], tui: [] },
      fileSources: { get: withSynthetic(completeSynthetic) },
      resolveImport: resolveWithSynthetic,
      nightlyEntries: [
        {
          filename: "2026-12-18.md",
          content: `# Nightly\n\n- **Verdict: GREEN**\n- Started ${nowIso}, ended ${nowIso}, wall 10s (0 min)\n`,
        },
      ],
      nowMs: Date.now(),
      analysisCache: testCache,
    });
    expect(relayPlan.mode).toBe("reach-only");
    const synthSelected = relayPlan.packages.daemon.selectedSlow.find((s) => s.pkgRel === "test/synthetic-r187-probe.real.test.ts");
    expect(synthSelected?.reason ?? "").toBe(`import-graph:${syntheticRelay}`);
    expect(relayPlan.packages.daemon.excludedSlow).toEqual([]);
  });

  it("census pin (R189): rejects every spawner-acquisition, aliasing, and external-module matrix row under @gate-subprocess-targets: none", () => {
    const sf = "packages/daemon/test/synthetic-r189-probe.real.test.ts";
    const helper = "packages/daemon/test/helpers/spawner-r189-probe.ts";
    const target = "packages/daemon/src/adapters/qfr4f-synthetic-probe.ts";
    const nodeArgs = `["${target}"]`;

    const matrix: readonly {
      readonly name: string;
      readonly body: string;
      readonly helperSrc?: string;
      readonly mode: "fail-closed" | "derive";
    }[] = [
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
      { name: "helper reexport named", body: `import {spawn} from "./helpers/spawner-r189-probe.js"; spawn(process.execPath, ${nodeArgs});`, helperSrc: `export {spawn} from "node:child_process";`, mode: "fail-closed" },
      { name: "worker named", body: `import {Worker} from "node:worker_threads"; new Worker("${target}");`, mode: "derive" },
      { name: "worker named bare", body: `import {Worker} from "worker_threads"; new Worker("${target}");`, mode: "derive" },
      { name: "worker default", body: `import wt from "node:worker_threads"; new wt.Worker("${target}");`, mode: "derive" },
      { name: "worker namespace", body: `import * as wt from "node:worker_threads"; new wt.Worker("${target}");`, mode: "derive" },
      { name: "execa named", body: `import {execa} from "execa"; execa(process.execPath, ${nodeArgs});`, mode: "fail-closed" },
      { name: "computed module", body: `const name=process.env.QFR4F_MODULE; const {spawn}=await import(name); spawn(process.execPath, ${nodeArgs});`, mode: "fail-closed" },
      { name: "eval built", body: `const cp=eval("require('node:child_process')"); cp.spawn(process.execPath, ${nodeArgs});`, mode: "fail-closed" },
      // Class-level aliasing, wrapping, re-export, and unknown third-party package rows:
      { name: "helper import+reexport", body: `import {spawn} from "./helpers/spawner-r189-probe.js"; spawn(process.execPath, ${nodeArgs});`, helperSrc: `import {spawn} from "node:child_process"; export {spawn};`, mode: "fail-closed" },
      { name: "helper export const alias", body: `import {run} from "./helpers/spawner-r189-probe.js"; run(process.execPath, ${nodeArgs});`, helperSrc: `import {spawn} from "node:child_process"; export const run = spawn;`, mode: "fail-closed" },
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

    const resolveSynthetic = (from: string, spec: string): string | null => {
      if (spec === "./helpers/spawner-r189-probe.js" && from === sf) return helper;
      if (spec === target) return target;
      return null;
    };

    for (const row of matrix) {
      const readNone = (f: string): string =>
        f === sf ? `// @gate-subprocess-targets: none\n${row.body}\n` : f === helper ? (row.helperSrc ?? "") : f === target ? "export const v = 1;\n" : "";
      const repNone = auditSlowSubprocessDeclarations({ daemon: [sf], cli: [], tui: [] }, readNone, resolveSynthetic);
      expect(repNone.excludedCount, `${row.name} must NOT be excluded under none`).toBe(0);
      expect(repNone.selectedReasons.has(sf), `${row.name} must be selected (RUN)`).toBe(true);
      if (row.mode === "fail-closed") {
        expect(repNone.underivableWithDecl.length, `${row.name} must fail closed in census`).toBe(1);
        // Even if the test declares the exact target, unproven acquisition forms MUST still fail closed.
        const readDecl = (f: string): string =>
          f === sf ? `// @gate-subprocess-targets: ${target}\n${row.body}\n` : f === helper ? (row.helperSrc ?? "") : f === target ? "export const v = 1;\n" : "";
        const repDecl = auditSlowSubprocessDeclarations({ daemon: [sf], cli: [], tui: [] }, readDecl, resolveSynthetic);
        expect(repDecl.excludedCount, `${row.name} fail-closed must NOT skip whatever is declared`).toBe(0);
        expect(repDecl.underivableWithDecl.length, `${row.name} fail-closed must remain underivable whatever is declared`).toBe(1);
      } else {
        expect(repNone.missingDerivedTargets, `${row.name} recognized static form must derive target`).toEqual([`${sf}: missing ${target}`]);
        const readDecl = (f: string): string =>
          f === sf ? `// @gate-subprocess-targets: ${target}\n${row.body}\n` : f === helper ? (row.helperSrc ?? "") : f === target ? "export const v = 1;\n" : "";
        const repDecl = auditSlowSubprocessDeclarations({ daemon: [sf], cli: [], tui: [] }, readDecl, resolveSynthetic);
        expect(repDecl.missingDerivedTargets, `${row.name} with exact declaration has 0 missing targets`).toEqual([]);
        expect(repDecl.underivableWithDecl, `${row.name} with exact declaration is derivable`).toEqual([]);
        expect(repDecl.excludedCount, `${row.name} with exact declaration skips on unrelated diff`).toBe(1);
      }
    }
  });

  it("census pin (R192): enforces R1/R2/R3 across reviewer gap rows, external-program repo args, inline -e guards, and pure extracted port probe", () => {
    const sf = "packages/daemon/test/synthetic-r192-probe.real.test.ts";
    const target = "packages/daemon/assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs";
    const launcher = "packages/daemon/src/adapters/qfr4f-launcher-probe.mjs";

    const auditSynthetic = (src: string) => {
      const read = (f: string): string =>
        f === sf
          ? src
          : f === target
            ? "module.exports = 1;\n"
            : f === launcher
              ? "console.log(process.argv[2] ?? 'ok');\n"
              : "";
      const resolveSynthetic = (_from: string, spec: string): string | null =>
        spec === target || spec === launcher ? spec : null;
      return auditSlowSubprocessDeclarations({ daemon: [sf], cli: [], tui: [] }, read, resolveSynthetic);
    };

    // Verbatim R192 gap-pin row 1 (F1): inline -e with spawner + argv + resolved repo target
    const r1 = auditSynthetic([
      "// @gate-subprocess-targets: none",
      "import {spawn} from 'node:child_process';",
      "import path from 'node:path';",
      `const targetPath = path.resolve(process.cwd(), '..', '..', '${target}');`,
      `const INLINE = "import('node:child_process').then(({spawn}) => spawn(process.execPath, [process.argv[1]]))";`,
      "spawn(process.execPath, ['-e', INLINE, targetPath]);",
    ].join("\n"));
    expect(r1.excludedCount).toBe(0);
    expect(r1.underivableWithDecl.length).toBe(1);
    expect(r1.missingDerivedTargets).toEqual([`${sf}: missing ${target}`]);

    // Verbatim R192 gap-pin row 2 (F2): non-inline Node script hiding 2nd repo path argument
    const r2 = auditSynthetic([
      `// @gate-subprocess-targets: ${launcher}`,
      "import {spawn} from 'node:child_process';",
      `spawn(process.execPath,['${launcher}','${target}']);`,
    ].join("\n"));
    expect(r2.excludedCount).toBe(0);
    expect(r2.missingDerivedTargets).toEqual([`${sf}: missing ${target}`]);

    // R1 on external program & R1 on JSON-encoded outer argv & R2/R3 negative cases:
    const failCases: readonly [string, string, "underivable" | "missing"][] = [
      ["R1 external binary repo arg", `// @gate-subprocess-targets: none\nimport {spawnSync} from 'node:child_process';\nspawnSync('git', ['hash-object', '${target}']);`, "missing"],
      ["R1 JSON-encoded outer argv", `// @gate-subprocess-targets: ${launcher}\nimport {spawnSync} from 'node:child_process';\nspawnSync(process.execPath, ['${launcher}', JSON.stringify([process.execPath, '${target}'])]);`, "missing"],
      ["R2 inline process.argv", `// @gate-subprocess-targets: none\nimport {spawnSync} from 'node:child_process';\nspawnSync(process.execPath, ['-e', 'console.log(process.argv[1])', 'ok']);`, "underivable"],
      ["R2 inline process.env", `// @gate-subprocess-targets: none\nimport {spawnSync} from 'node:child_process';\nspawnSync(process.execPath, ['--eval', 'console.log(process.env.X)']);`, "underivable"],
      ["R2 inline require", `// @gate-subprocess-targets: none\nimport {spawnSync} from 'node:child_process';\nspawnSync(process.execPath, ['-e', "require('node:net')"]);`, "underivable"],
      ["R3 unresolved --import loader", `// @gate-subprocess-targets: ${launcher}\nimport {spawnSync} from 'node:child_process';\nspawnSync(process.execPath, ['--import', loaderPath, '${launcher}']);`, "underivable"],
      ["R3 omitted --import repo target", `// @gate-subprocess-targets: ${launcher}\nimport {spawnSync} from 'node:child_process';\nspawnSync(process.execPath, ['--import', '${target}', '${launcher}']);`, "missing"],
      ["R3 unresolved code path expr", `// @gate-subprocess-targets: ${launcher}\nimport {spawnSync} from 'node:child_process';\nimport {resolve} from 'node:path';\nspawnSync(process.execPath, ['${launcher}', resolve(unknownDir, 'x.mjs')]);`, "underivable"],
      ["R3 python3 -c", `// @gate-subprocess-targets: none\nimport {spawnSync} from 'node:child_process';\nspawnSync('python3', ['-c', 'print(1)']);`, "underivable"],
    ];
    for (const [label, src, expectKind] of failCases) {
      const rep = auditSynthetic(src);
      expect(rep.excludedCount, `${label} must NOT be excluded`).toBe(0);
      expect(rep.selectedReasons.has(sf), `${label} must be RUN`).toBe(true);
      if (expectKind === "underivable") {
        expect(rep.underivableWithDecl.length, `${label} must be underivable`).toBe(1);
      } else {
        expect(rep.missingDerivedTargets, `${label} must derive ${target}`).toEqual([`${sf}: missing ${target}`]);
      }
    }

    // Pure data-only helper (test-port-probe.mjs) derives cleanly with 0 underivable sites;
    // orphan-reaper.ts (inline WATCHDOG_LAUNCHER) honestly fails closed under R2.
    const portProbeDerived = deriveSubprocessTargetsForFile(
      "packages/daemon/test/helpers/test-ports-core.mjs",
      { get: readCached },
      resolveImport,
    );
    expect(portProbeDerived.underivable).toEqual([]);
    expect(portProbeDerived.targets).toContain("packages/daemon/test/helpers/test-port-probe.mjs");

    const orphanReaperDerived = deriveSubprocessTargetsForFile(
      "packages/daemon/test/helpers/orphan-reaper.ts",
      { get: readCached },
      resolveImport,
    );
    expect(orphanReaperDerived.underivable.length).toBeGreaterThan(0);
  });

  it("census pin (R200 Round-5): analyses derived helpers/launchers recursively and applies R3 inside them", () => {
    const sf = "packages/daemon/test/synthetic-r200-probe.real.test.ts";
    const launcher = "packages/daemon/test/helpers/r200-census-launcher.mjs";
    const launcherB = "packages/daemon/test/helpers/r200-census-launcher-b.mjs";
    const subHelper = "packages/daemon/test/helpers/r200-census-sub.mjs";
    const fixedChild = "packages/daemon/test/helpers/r200-census-child.mjs";

    const runAudit = (files: Record<string, string>) => {
      const read = (f: string): string => files[f] ?? "";
      const resolveSynthetic = (from: string, spec: string): string | null => {
        if (spec === "./r200-census-sub.mjs" && from === launcher) return subHelper;
        return spec in files ? spec : null;
      };
      return auditSlowSubprocessDeclarations({ daemon: [sf], cli: [], tui: [] }, read, resolveSynthetic);
    };

    // 1. Exact R200 failing case: static launcher executes spawn(process.execPath, [process.argv[2]])
    const r200 = runAudit({
      [sf]: `// @gate-subprocess-targets: ${launcher}\nimport { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, ['${launcher}', process.env.SCRIPT]);\n`,
      [launcher]: "import { spawn } from 'node:child_process';\nspawn(process.execPath, [process.argv[2]]);\n",
    });
    expect(r200.excludedCount).toBe(0);
    expect(r200.underivableWithDecl.length).toBe(1);

    // 2. Generic JSON-argv launcher
    const jsonGeneric = runAudit({
      [sf]: `// @gate-subprocess-targets: ${launcher}\nimport { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, ['${launcher}', JSON.stringify(['/bin/sh', '-c', 'echo hi'])]);\n`,
      [launcher]: "import { spawn } from 'node:child_process';\nconst [file, ...args] = JSON.parse(process.argv[2]);\nif (file === '/bin/sh') spawn('/bin/sh', args);\n",
    });
    expect(jsonGeneric.excludedCount).toBe(0);
    expect(jsonGeneric.underivableWithDecl.length).toBe(1);

    // 3. 2-hop chained dynamic launcher
    const twoHop = runAudit({
      [sf]: `// @gate-subprocess-targets: ${launcher}, ${launcherB}\nimport { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, ['${launcher}', process.env.SCRIPT]);\n`,
      [launcher]: `import { spawn } from 'node:child_process';\nspawn(process.execPath, ['${launcherB}', process.argv[2]]);\n`,
      [launcherB]: "import { spawn } from 'node:child_process';\nspawn(process.execPath, [process.argv[2]]);\n",
    });
    expect(twoHop.excludedCount).toBe(0);
    expect(twoHop.underivableWithDecl.length).toBe(1);

    // 4. Launcher importing a dynamic sub-helper
    const importedSub = runAudit({
      [sf]: `// @gate-subprocess-targets: ${launcher}\nimport { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, ['${launcher}']);\n`,
      [launcher]: "import { run } from './r200-census-sub.mjs';\nrun();\n",
      [subHelper]: "import { spawn } from 'node:child_process';\nexport function run() { spawn(process.execPath, [process.env.SCRIPT]); }\n",
    });
    expect(importedSub.excludedCount).toBe(0);
    expect(importedSub.underivableWithDecl.length).toBe(1);

    // 5. Spread of caller-supplied nodeArgs before script
    const nodeArgsSpread = runAudit({
      [sf]: `// @gate-subprocess-targets: ${fixedChild}\nimport { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, [...(opts.nodeArgs ?? []), '${fixedChild}']);\n`,
      [fixedChild]: "console.log('ok');\n",
    });
    expect(nodeArgsSpread.excludedCount).toBe(0);
    expect(nodeArgsSpread.underivableWithDecl.length).toBe(1);

    // 6. Positive control: fixed-program + fixed-script literal launcher with data-only argv
    const fixedLauncherSrc = `import { spawn } from 'node:child_process';\nspawn(process.execPath, ['${fixedChild}', String(Number(process.argv[2]))]);\n`;
    const fixedChildSrc = "console.log(Number(process.argv[2]) + 1);\n";
    const missingChild = runAudit({
      [sf]: `// @gate-subprocess-targets: ${launcher}\nimport { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, ['${launcher}', '8080']);\n`,
      [launcher]: fixedLauncherSrc,
      [fixedChild]: fixedChildSrc,
    });
    expect(missingChild.excludedCount).toBe(0);
    expect(missingChild.missingDerivedTargets).toEqual([`${sf}: missing ${fixedChild}`]);

    const completeFixed = runAudit({
      [sf]: `// @gate-subprocess-targets: ${launcher}, ${fixedChild}\nimport { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, ['${launcher}', '8080']);\n`,
      [launcher]: fixedLauncherSrc,
      [fixedChild]: fixedChildSrc,
    });
    expect(completeFixed.missingDerivedTargets).toEqual([]);
    expect(completeFixed.underivableWithDecl).toEqual([]);
    expect(completeFixed.excludedCount).toBe(1);

    // 7. R204 F1: derived src launcher importing a sibling src helper under packages/daemon/src/adapters/
    const srcLauncher = "packages/daemon/src/adapters/r204-census-launcher.mjs";
    const srcSibling = "packages/daemon/src/adapters/r204-census-helper.mjs";
    const runSrcAudit = (siblingSrc: string) => {
      const files: Record<string, string> = {
        [sf]: `// @gate-subprocess-targets: ${srcLauncher}\nimport { spawnSync } from 'node:child_process';\nspawnSync(process.execPath, ['${srcLauncher}']);\n`,
        [srcLauncher]: "import { run } from './r204-census-helper.mjs';\nrun();\n",
        [srcSibling]: siblingSrc,
      };
      const read = (f: string): string => files[f] ?? "";
      const resolveSynthetic = (from: string, spec: string): string | null => {
        if (spec === "./r204-census-helper.mjs" && from === srcLauncher) return srcSibling;
        return spec in files ? spec : null;
      };
      return auditSlowSubprocessDeclarations({ daemon: [sf], cli: [], tui: [] }, read, resolveSynthetic);
    };
    const r204Dyn = runSrcAudit("import { spawn } from 'node:child_process';\nexport function run() { spawn(process.execPath, [process.env.SCRIPT]); }\n");
    expect(r204Dyn.excludedCount).toBe(0);
    expect(r204Dyn.underivableWithDecl.length).toBe(1);

    const r204DataOnly = runSrcAudit("export function run() { return 42; }\n");
    expect(r204DataOnly.missingDerivedTargets).toEqual([]);
    expect(r204DataOnly.underivableWithDecl).toEqual([]);
    expect(r204DataOnly.excludedCount).toBe(1);
  });
});
