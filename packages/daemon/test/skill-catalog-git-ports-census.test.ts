// workspaces-7c2 (CoS ruling A-scoped): production reaches git and the tree for the catalog git judgement only through the
// CatalogGitReads port, wired with the adapter at startup.ts and in the CLI. The domain keeps one optional fallback, for tests only
// (TEST_ONLY_FALLBACK_CATALOG_GIT_READS in skill-catalog.ts), so this census is what keeps production on the port: every call in
// packages/daemon/src and packages/cli/src to a function that judges the catalog's git directory, or forwards to one, must carry
// the port, and so must the composition root's constructions. Parsed with the compiler, not grepped, so a call split over lines or
// built from a variable is read whole.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const PACKAGES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ROOTS = [path.join(PACKAGES, "daemon", "src"), path.join(PACKAGES, "cli", "src")];

/** Calls that judge the catalog's git directory, or pass a context down to one that does. */
const CALLS = new Set(["resolveSkillLoadout", "resolveNodeConfig", "rigPreflight", "preflightValidatedSpec", "catalogGitProblem", "catalogGitDirs", "judgeCatalogGit"]);
/** The composition root's constructions whose deps carry the port to those calls. */
const CONSTRUCTIONS = new Set(["PodRigInstantiator", "HostReadinessService"]);
/** The port, by name; or the instantiator's funnel, which returns it (pinned below). */
const CARRIES_PORT = /\bcatalogGitReads\b|\bcatalogJudge\b/;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (/\.(ts|tsx|mts|cts)$/.test(name) && !/\.d\.[mc]?ts$/.test(name)) out.push(p);
  }
  return out;
}

function calleeName(expr: ts.Expression): string | undefined {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return undefined;
}

interface Site { file: string; line: number; callee: string; construction: boolean; text: string }

/** Every target call and construction, with the text of its arguments; an identifier argument also brings the initializer of each
 *  variable of that name declared in the same file (`const ctx = {...}; resolveNodeConfig(ctx)`). */
function census(): { files: number; sites: Site[] } {
  const sites: Site[] = [];
  const files = ROOTS.flatMap(sourceFiles);
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const initializers = new Map<string, string[]>();
    const collect = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        initializers.set(node.name.text, [...(initializers.get(node.name.text) ?? []), node.initializer.getText(sf)]);
      }
      ts.forEachChild(node, collect);
    };
    collect(sf);
    const visit = (node: ts.Node): void => {
      const isCall = ts.isCallExpression(node);
      if (isCall || ts.isNewExpression(node)) {
        const callee = calleeName(node.expression);
        const construction = !isCall;
        if (callee && (construction ? CONSTRUCTIONS.has(callee) : CALLS.has(callee))) {
          const args = node.arguments ?? ts.factory.createNodeArray();
          const parts = args.map((a) => ts.isIdentifier(a) ? [a.text, ...(initializers.get(a.text) ?? [])].join("\n") : a.getText(sf));
          sites.push({ file: path.relative(PACKAGES, file), line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, callee, construction, text: parts.join("\n") });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { files: files.length, sites };
}

const { files, sites } = census();

describe("the catalog git judgement's port reaches every production call (workspaces-7c2)", () => {
  it("population: the census reads both packages and finds every known caller", () => {
    expect(files).toBeGreaterThan(500);
    const where = new Set(sites.map((s) => `${s.file} ${s.callee}`));
    for (const known of [
      "cli/src/commands/skill.ts resolveSkillLoadout", "cli/src/commands/context.ts resolveSkillLoadout",
      "daemon/src/domain/profile-resolver.ts catalogGitProblem", "daemon/src/domain/profile-resolver.ts resolveSkillLoadout",
      "daemon/src/domain/host-readiness.ts judgeCatalogGit", "daemon/src/domain/host-readiness.ts catalogGitDirs",
      "daemon/src/domain/rigspec-instantiator.ts resolveNodeConfig", "daemon/src/domain/rigspec-preflight.ts resolveNodeConfig",
      "daemon/src/routes/rigspec.ts rigPreflight", "daemon/src/domain/bootstrap-orchestrator.ts rigPreflight",
      "daemon/src/startup.ts PodRigInstantiator", "daemon/src/startup.ts HostReadinessService",
    ]) expect(where, known).toContain(known);
  });

  it("every call into the judgement, and every call that forwards to one, carries the port", () => {
    const missing = sites.filter((s) => !s.construction && !CARRIES_PORT.test(s.text)).map((s) => `${s.file}:${s.line} ${s.callee}`);
    expect(missing).toEqual([]);
  });

  it("the composition root hands the adapter to the instantiator and to host readiness by name", () => {
    const built = sites.filter((s) => s.construction);
    expect(built.map((s) => `${s.file} ${s.callee}`).sort()).toEqual(["daemon/src/startup.ts HostReadinessService", "daemon/src/startup.ts PodRigInstantiator"]);
    for (const s of built) expect(s.text, `${s.file}:${s.line}`).toMatch(/\bcatalogGitReads:\s*NODE_CATALOG_GIT_READS\b/);
  });

  it("the instantiator's funnel, catalogJudge(), returns the port it was given", () => {
    const src = readFileSync(path.join(PACKAGES, "daemon/src/domain/rigspec-instantiator.ts"), "utf8");
    const body = /\n {2}catalogJudge\(\)[^\n]*\{\n([\s\S]*?)\n {2}\}\n/.exec(src)?.[1] ?? "";
    expect(body).toMatch(/catalogGitReads: this\.deps\.catalogGitReads/);
  });

  it("the test-only fallback is named nowhere in production but where the domain declares it", () => {
    const naming = ROOTS.flatMap(sourceFiles).filter((f) => readFileSync(f, "utf8").includes("TEST_ONLY_FALLBACK_CATALOG_GIT_READS"));
    expect(naming.map((f) => path.relative(PACKAGES, f))).toEqual(["daemon/src/domain/skill-catalog.ts"]);
  });
});
