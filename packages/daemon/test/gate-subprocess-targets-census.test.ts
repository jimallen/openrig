// workspaces-qfr4f: census pinning that every subprocess-spawning slow test file
// under packages/{daemon,cli,tui}/test carries a valid, resolving
// `// @gate-subprocess-targets: ...` declaration or is RUN unconditionally by
// selectGatePlan (fail closed).
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  classifyDynamicReachIndicators,
  extractImportSpecifiers,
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

const KNOWN_REPO_SUBPROCESS_MARKERS: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: "cli/dist/bin-wrapper.js", re: /cli\/dist\/bin-wrapper\.js/ },
  { label: "DAEMON_ENTRYPOINT", re: /\bDAEMON_ENTRYPOINT\b/ },
  { label: "pi-runner.ts", re: /\bpi-runner\.ts\b/ },
  { label: "delivery-daemon.ts", re: /\bdelivery-daemon\.ts\b/ },
  { label: "lifecycle-ops-daemon.ts", re: /\blifecycle-ops-daemon\.ts\b/ },
  { label: "*-pump-daemon.ts", re: /-[a-z-]+-daemon\.ts\b/ },
  { label: "tui dist/main.js", re: /["'`]dist\/main\.js["'`]/ },
  { label: "activity-relay.cjs", re: /\bactivity-relay\.cjs\b/ },
];

describe("reach-only gate subprocess target declarations census (workspaces-qfr4f)", () => {
  it("every subprocess-spawning slow test carries a valid resolving declaration or is RUN unconditionally", () => {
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
    const allSlow = [...slowByPkg.daemon, ...slowByPkg.cli, ...slowByPkg.tui];
    expect(allSlow.length, "positive control: slow test population must be non-trivial").toBeGreaterThanOrEqual(90);

    const invalidDecls: string[] = [];
    const unresolvedTargets: string[] = [];
    const undeclaredSubprocessTests: string[] = [];
    const missingExplicitForRepoSubprocess: string[] = [];
    let declaredCount = 0;

    const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    const unrelatedPlan = selectGatePlan({
      baseRef: "a".repeat(40),
      headRef: "b".repeat(40),
      changedFiles: ["packages/daemon/src/domain/__qfr4f_synthetic_unrelated__.ts"],
      diffText:
        "diff --git a/packages/daemon/src/domain/__qfr4f_synthetic_unrelated__.ts b/packages/daemon/src/domain/__qfr4f_synthetic_unrelated__.ts\n+export const _qfr4fUnrelated = 1;\n",
      packageTests: slowByPkg,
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
    expect(unrelatedPlan.mode).toBe("reach-only");

    const excludedSet: Set<string> = new Set();
    for (const pkg of ["daemon", "cli", "tui"] as const) {
      for (const item of unrelatedPlan.packages[pkg].excludedSlow) {
        excludedSet.add(`packages/${pkg}/${item.pkgRel}`);
      }
    }

    for (const sf of allSlow) {
      const src = readCached(sf);
      const decl = parseSubprocessTargetDeclaration(src);
      if (decl.present) {
        declaredCount += 1;
        if (!decl.valid) {
          invalidDecls.push(`${sf}: ${String(decl.error)}`);
          continue;
        }
        for (const target of decl.targets) {
          const resolved = resolveImport(sf, target);
          if (!resolved) {
            unresolvedTargets.push(`${sf} -> ${target}`);
          }
        }
        if (decl.none) {
          // Verify no test-tree file in sf's helper closure spawns a known repo entrypoint while declaring `none`.
          const visited: Set<string> = new Set([sf]);
          const q = [sf];
          while (q.length > 0) {
            const cur = q.shift() ?? "";
            const curSrc = readCached(cur);
            for (const marker of KNOWN_REPO_SUBPROCESS_MARKERS) {
              if (marker.re.test(curSrc)) {
                missingExplicitForRepoSubprocess.push(`${sf} (via ${cur}: ${marker.label})`);
              }
            }
            for (const spec of extractImportSpecifiers(curSrc)) {
              const target = resolveImport(cur, spec);
              if (target && (target.includes("/test/") || target.startsWith("test/")) && !visited.has(target)) {
                visited.add(target);
                q.push(target);
              }
            }
          }
        }
      } else {
        const ind = classifyDynamicReachIndicators(src);
        if ((ind.subprocess || ind.hard) && excludedSet.has(sf)) {
          undeclaredSubprocessTests.push(`${sf} (${String(ind.subprocess ?? ind.hard)})`);
        }
      }
    }

    expect(invalidDecls, "malformed @gate-subprocess-targets declarations").toEqual([]);
    expect(unresolvedTargets, "declared @gate-subprocess-targets that do not resolve to a repo file").toEqual([]);
    expect(
      missingExplicitForRepoSubprocess,
      "slow tests declaring `@gate-subprocess-targets: none` while spawning a known repo entrypoint",
    ).toEqual([]);
    expect(
      undeclaredSubprocessTests,
      "undeclared subprocess-spawning slow tests that were NOT kept RUN unconditionally",
    ).toEqual([]);
    expect(declaredCount, "positive control: repo slow tests carry explicit declarations").toBeGreaterThanOrEqual(80);
    expect(excludedSet.size, "positive control: reach-only actually skips unrelated declared slow tests").toBeGreaterThanOrEqual(50);
  });
});
