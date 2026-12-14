// workspaces-pocg.10.16 & workspaces-pocg.10.32: all 5 package-* modules live in domain/bundle/ with zero root package-*.ts files, shims, or old-path references.
// Threat: flat root package-*.ts shims or stale old-path imports split the bundle bounded context across two directories and let persistence-boundary checks read a stale or missing file.
import { execFileSync } from "node:child_process";
import { isUtf8 } from "node:buffer";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { censusTimeout } from "./helpers/wait-timeout.js";
// workspaces-8or4: this census costs 8.4 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(8_400) });

const ROOT = resolve(import.meta.dirname, "../../..");
const DOMAIN = join(ROOT, "packages/daemon/src/domain");
const BUNDLE_DIR = join(DOMAIN, "bundle");
const MOVED = [
  "package-install-service",
  "package-manifest",
  "package-repository",
  "package-resolve-helper",
  "package-resolver",
] as const;
const OLD_JS = new Set(MOVED.map((name) => join(DOMAIN, `${name}.js`)));
const OLD_BASE = new Set(MOVED.map((name) => join(DOMAIN, name)));
const SOURCE_PATH_RE = new RegExp(`(?:^|[^A-Za-z0-9_])(?:src/)?domain/(?:${MOVED.join("|")})(?:\\.(?:ts|js))?(?![A-Za-z0-9_.-])`, "gm");
const RELATIVE_PATH_RE = /\.\.?\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+/g;
// Lossless AST prefilter (workspaces-9bd48): a TS string/template literal whose decoded value names a moved module
// must either contain its literal stem or use a backslash escape outside ordinary single-char control/quote escapes.
const STRING_ESCAPE_RE = /\\[^'"\\bfnrtv]/;
const mentionsMoved = (text: string): boolean => MOVED.some((name) => text.includes(name));

/** Inspect literal module references, including import types, dynamic imports, require, and vi.mock. */
function oldReferences(file: string, text: string): string[] {
  if (!mentionsMoved(text) && !STRING_ESCAPE_RE.test(text)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
  const hits: string[] = [];
  function record(node: ts.Node): void {
    if (ts.isStringLiteralLike(node) && node.text.startsWith(".") && OLD_JS.has(resolve(dirname(file), node.text))) {
      hits.push(node.text);
    }
  }
  function visit(node: ts.Node): void {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      record(node.moduleSpecifier);
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      record(node.argument.literal);
    }
    if (
      ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || node.expression.getText(source) === "vi.mock"
        || node.expression.getText(source) === "require")
      && node.arguments[0]
    ) {
      record(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return hits;
}

/** Find source-path text and relative module specifiers in any tracked text format. */
function oldTextReferences(file: string, text: string): string[] {
  if (!mentionsMoved(text)) return [];
  const hits = [...text.matchAll(SOURCE_PATH_RE)].map((match) => match[0].trim());
  for (const match of text.matchAll(RELATIVE_PATH_RE)) {
    const resolvedPath = resolve(dirname(file), match[0]);
    const base = resolvedPath.replace(/\.(?:ts|js)$/, "");
    if (OLD_BASE.has(base)) hits.push(match[0]);
  }
  return hits;
}

describe("workspaces-pocg.10.16 & workspaces-pocg.10.32: package-* modules live in domain/bundle/", () => {
  it("moves all 5 package-* modules into domain/bundle/ with zero root package-*.ts files, shims, or old-path references", () => {
    expect(MOVED).toHaveLength(5);
    expect(
      readdirSync(DOMAIN).filter((entry) => /^package-.*\.ts$/.test(entry)),
      "zero root package-*.ts files remaining",
    ).toEqual([]);
    for (const name of MOVED) {
      expect(existsSync(join(DOMAIN, `${name}.ts`)), `root file absent: ${name}`).toBe(false);
      const target = join(BUNDLE_DIR, `${name}.ts`);
      expect(existsSync(target), `bundle file present: ${name}`).toBe(true);
      const ownLines = readFileSync(target, "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("//") && !line.startsWith("*") && !line.startsWith("/*"))
        .filter((line) => !/^(export\s+(\*|\{[^}]*\})\s+from\s|import\s)/.test(line));
      expect(ownLines.length, `non-stub implementation: ${name}`).toBeGreaterThanOrEqual(3);
    }

    const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
    expect(tracked.length).toBeGreaterThan(1000);
    let textFiles = 0;
    const offenders = tracked.flatMap((file) => {
      const absolute = join(ROOT, file);
      if (!existsSync(absolute)) return [];
      const bytes = readFileSync(absolute);
      if (bytes.includes(0) || !isUtf8(bytes)) return [];
      textFiles++;
      const text = bytes.toString("utf8");
      const refs = oldTextReferences(absolute, text);
      if (/\.tsx?$/.test(file)) refs.push(...oldReferences(absolute, text));
      return refs.map((ref) => `${relative(ROOT, absolute)}: ${ref}`);
    });
    console.log(
      `pocg10-bundle-package old-path census: tracked=${String(tracked.length)} scanned=${String(tracked.length)} text=${String(textFiles)} binary=${String(tracked.length - textFiles)}`,
    );
    expect(textFiles).toBeGreaterThan(1000);
    expect(offenders).toEqual([]);
  });

  it("positive control: detects planted AST and text old-path references", () => {
    const fixture = join(DOMAIN, "fixture.ts");
    const relInstall = "./" + "package-install-service.js";
    const relManifest = "./" + "package-manifest.js";
    const relRepo = "./" + "package-repository.js";
    const relHelper = "./" + "package-resolve-helper.js";
    const relResolver = "./" + "package-resolver.js";
    const snippet = [
      `import "${relInstall}";`,
      `export * from "${relManifest}";`,
      `import type { PackageRepository } from "${relRepo}";`,
      `type T = import("${relHelper}").ResolveResult;`,
      `void import("${relResolver}");`,
      `vi.mock("${relInstall}");`,
    ].join(" ");
    expect(oldReferences(fixture, snippet)).toHaveLength(6);

    const escaped = 'import "./package' + String.fromCharCode(92) + 'u002dresolver.js";';
    expect(oldReferences(fixture, escaped)).toEqual([relResolver]);

    const probe = join(ROOT, "scripts", "probe.mjs");
    const oldImport = "../packages/daemon/src/" + "domain/" + "package-resolver.js";
    const oldSource = "packages/daemon/src/" + "domain/" + "package-install-service.ts";
    const oldRepoSource = "packages/daemon/src/" + "domain/" + "package-repository.ts";
    expect(oldTextReferences(probe, `import "${oldImport}";`)).not.toEqual([]);
    expect(oldTextReferences(probe, `readFileSync("${oldSource}");`)).not.toEqual([]);
    expect(oldTextReferences(probe, `readFileSync("${oldRepoSource}");`)).not.toEqual([]);
    expect(oldTextReferences(probe, `import "${oldImport.slice(0, -3)}";`)).not.toEqual([]);
  });

  it("negative control: accepts new domain/bundle/ paths and adapters/sqlite-package-repository.js", () => {
    const fixture = join(DOMAIN, "fixture.ts");
    const lawful = [
      'import "./bundle/package-install-service.js";',
      'import "./bundle/package-manifest.js";',
      'import "./bundle/package-repository.js";',
      'import "./bundle/package-resolve-helper.js";',
      'import "./bundle/package-resolver.js";',
      'import "../adapters/sqlite-package-repository.js";',
    ].join("\n");
    expect(oldReferences(fixture, lawful)).toEqual([]);
    expect(oldTextReferences(fixture, lawful)).toEqual([]);

    const probe = join(ROOT, "scripts", "probe.mjs");
    expect(
      oldTextReferences(probe, 'import "../packages/daemon/src/domain/bundle/package-repository.js"; import "../packages/daemon/src/adapters/sqlite-package-repository.js";'),
    ).toEqual([]);
  });
});
