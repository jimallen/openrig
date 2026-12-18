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

    // Mutant 1 (R187 F2): wrong `none` on whoami-hc-identity.real.test.ts
    const whoamiFile = "packages/cli/test/whoami-hc-identity.real.test.ts";
    const whoamiWrongNone = readCached(whoamiFile).replace(
      /^\/\/\s*@gate-subprocess-targets:.*$/m,
      "// @gate-subprocess-targets: none",
    );
    const m1 = auditSlowSubprocessDeclarations(
      { daemon: [], cli: [whoamiFile], tui: [] },
      withOverride(whoamiFile, whoamiWrongNone),
      resolveImport,
    );
    expect(m1.missingDerivedTargets).toEqual([`${whoamiFile}: missing packages/cli/src/commands/whoami.ts`]);
    expect(m1.selectedReasons.get(whoamiFile) ?? "").toMatch(/incomplete-subprocess-declaration:/);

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

    // Mutant 3 (R187 F2): missing/nonexistent path in whoami-hc-identity.real.test.ts
    const whoamiMissingPath = readCached(whoamiFile).replace(
      "packages/cli/src/commands/whoami.ts",
      "packages/cli/src/commands/nonexistent-r187-target.ts",
    );
    const m3 = auditSlowSubprocessDeclarations(
      { daemon: [], cli: [whoamiFile], tui: [] },
      withOverride(whoamiFile, whoamiMissingPath),
      resolveImport,
    );
    expect(m3.unresolvedTargets).toEqual([`${whoamiFile} -> packages/cli/src/commands/nonexistent-r187-target.ts`]);
    expect(m3.selectedReasons.get(whoamiFile) ?? "").toMatch(/unresolved-subprocess-target:/);

    // Mutant 4 (R187 CoS principle): adding `@gate-subprocess-targets: none` to an underivable `sh -c` test still fails closed
    const shFile = "packages/daemon/test/restore-own-row-cli.integration.test.ts";
    const shWithDecl = `// @gate-subprocess-targets: none\n${readCached(shFile)}`;
    const m4 = auditSlowSubprocessDeclarations(
      { daemon: [shFile], cli: [], tui: [] },
      withOverride(shFile, shWithDecl),
      resolveImport,
    );
    expect(m4.underivableWithDecl.length).toBe(1);
    expect(m4.selectedReasons.get(shFile) ?? "").toMatch(/underivable-subprocess-target:/);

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
});
