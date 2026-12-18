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
  deriveSubprocessTargetsForFile,
  isSlowTestFile,
  parseSubprocessTargetDeclaration,
  selectGatePlan,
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
): SlowAuditReport {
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
    const derived = deriveSubprocessTargetsForFile(sf, { get: readSource }, resolveImport);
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

  it("every declared slow test covers all statically derived spawn targets and underivable slow tests RUN unconditionally", () => {
    const report = auditSlowSubprocessDeclarations(slowByPkg, readCached, resolveImport);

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
    expect(report.declaredCount, "positive control: statically derivable slow tests carry explicit declarations").toBeGreaterThanOrEqual(75);
    expect(report.underivableCount, "positive control: dynamic-spawn slow tests remain honestly underivable and RUN").toBeGreaterThanOrEqual(10);
    expect(report.excludedCount, "positive control: reach-only skips unrelated declared slow tests").toBeGreaterThanOrEqual(50);
  });

  it("catches all three R187 reviewer mutants (wrong none, omitted target, missing path), underivable override, and F1 activity-relay reach", () => {
    const withOverride = (file: string, nextContent: string) => (relPath: string): string =>
      relPath === file ? nextContent : readCached(relPath);

    // Mutant 1 (R187 F2): wrong `none` on a single-target declared slow test
    const tuiTargetFile = "packages/tui/test/cli-home-token-transport.real.test.ts";
    const tuiWrongNone = readCached(tuiTargetFile).replace(
      /^\/\/\s*@gate-subprocess-targets:.*$/m,
      "// @gate-subprocess-targets: none",
    );
    const m1 = auditSlowSubprocessDeclarations(
      { daemon: [], cli: [], tui: [tuiTargetFile] },
      withOverride(tuiTargetFile, tuiWrongNone),
      resolveImport,
    );
    expect(m1.missingDerivedTargets).toEqual([`${tuiTargetFile}: missing packages/tui/src/main.ts`]);
    expect(m1.selectedReasons.get(tuiTargetFile) ?? "").toMatch(/incomplete-subprocess-declaration:/);

    // Mutant 2 (R187 F2): omitted executed target (`activity-relay.cjs`) in delivery-review.real.test.ts
    const deliveryFile = "packages/daemon/test/delivery-review.real.test.ts";
    const deliveryOmitted = readCached(deliveryFile).replace(
      "packages/daemon/assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs, ",
      "",
    );
    const m2 = auditSlowSubprocessDeclarations(
      { daemon: [deliveryFile], cli: [], tui: [] },
      withOverride(deliveryFile, deliveryOmitted),
      resolveImport,
    );
    expect(m2.missingDerivedTargets).toEqual([
      `${deliveryFile}: missing packages/daemon/assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs`,
    ]);
    expect(m2.selectedReasons.get(deliveryFile) ?? "").toMatch(/incomplete-subprocess-declaration:/);

    // Mutant 3 (R187 F2): missing/nonexistent path in cli-home-token-transport.real.test.ts
    const tuiMissingPath = readCached(tuiTargetFile).replace(
      "packages/tui/src/main.ts",
      "packages/tui/src/nonexistent-r187-target.ts",
    );
    const m3 = auditSlowSubprocessDeclarations(
      { daemon: [], cli: [], tui: [tuiTargetFile] },
      withOverride(tuiTargetFile, tuiMissingPath),
      resolveImport,
    );
    expect(m3.unresolvedTargets).toEqual([`${tuiTargetFile} -> packages/tui/src/nonexistent-r187-target.ts`]);
    expect(m3.selectedReasons.get(tuiTargetFile) ?? "").toMatch(/unresolved-subprocess-target:/);

    // Mutant 4 (R187 CoS principle + R189 class fail-closed): adding `@gate-subprocess-targets` to
    // underivable real tests (`sh -c`, `createRequire`+`esbuild`, `promisify(execFile)`) still fails closed
    const shFile = "packages/daemon/test/restore-own-row-cli.integration.test.ts";
    const shWithDecl = `// @gate-subprocess-targets: none\n${readCached(shFile)}`;
    const m4 = auditSlowSubprocessDeclarations(
      { daemon: [shFile], cli: [], tui: [] },
      withOverride(shFile, shWithDecl),
      resolveImport,
    );
    expect(m4.underivableWithDecl.length).toBe(1);
    expect(m4.selectedReasons.get(shFile) ?? "").toMatch(/underivable-subprocess-target:/);

    const whoamiFile = "packages/cli/test/whoami-hc-identity.real.test.ts";
    const whoamiWithDecl = `// @gate-subprocess-targets: packages/cli/src/commands/whoami.ts\n${readCached(whoamiFile)}`;
    const m4b = auditSlowSubprocessDeclarations(
      { daemon: [], cli: [whoamiFile], tui: [] },
      withOverride(whoamiFile, whoamiWithDecl),
      resolveImport,
    );
    expect(m4b.underivableWithDecl.length).toBe(1);
    expect(m4b.selectedReasons.get(whoamiFile) ?? "").toMatch(/underivable-subprocess-target:/);

    const rvFile = "packages/daemon/test/runtime-verifier.hc.real.test.ts";
    const rvWithDecl = `// @gate-subprocess-targets: none\n${readCached(rvFile)}`;
    const m4c = auditSlowSubprocessDeclarations(
      { daemon: [rvFile], cli: [], tui: [] },
      withOverride(rvFile, rvWithDecl),
      resolveImport,
    );
    expect(m4c.underivableWithDecl.length).toBe(1);
    expect(m4c.selectedReasons.get(rvFile) ?? "").toMatch(/underivable-subprocess-target:/);

    // F1 regression pin: changing ONLY activity-relay.cjs selects delivery-review-security.real.test.ts by import-graph
    const relayAsset = "packages/daemon/assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs";
    const secFile = "packages/daemon/test/delivery-review-security.real.test.ts";
    const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    const relayPlan = selectGatePlan({
      baseRef: "a".repeat(40),
      headRef: "b".repeat(40),
      changedFiles: [relayAsset],
      diffText: `diff --git a/${relayAsset} b/${relayAsset}\n+const _r187Pin = 1;\n`,
      packageTests: { daemon: [secFile, deliveryFile], cli: [], tui: [] },
      fileSources: { get: readCached },
      resolveImport,
      nightlyEntries: [
        {
          filename: "2026-12-18.md",
          content: `# Nightly\n\n- **Verdict: GREEN**\n- Started ${nowIso}, ended ${nowIso}, wall 10s (0 min)\n`,
        },
      ],
      nowMs: Date.now(),
    });
    expect(relayPlan.mode).toBe("reach-only");
    const secSelected = relayPlan.packages.daemon.selectedSlow.find((s) => s.pkgRel === "test/delivery-review-security.real.test.ts");
    expect(secSelected?.reason ?? "").toBe(`import-graph:${relayAsset}`);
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
});
