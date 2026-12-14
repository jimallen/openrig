// workspaces-pocg.10.29: pure worktree rule modules live under domain/worktree/ with zero root shims or old-path references.
import { execFileSync } from "node:child_process";
import { isUtf8 } from "node:buffer";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { censusTimeout } from "./helpers/wait-timeout.js";
// workspaces-8or4: this census costs 7.8 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(7_800) });

const ROOT = resolve(import.meta.dirname, "../../..");
const DOMAIN = join(ROOT, "packages/daemon/src/domain");
const WORKTREE = ["worktree-gc", "worktree-process-classification", "worktree-removal"] as const;
const OLD = new Set(WORKTREE.map((name) => join(DOMAIN, `${name}.js`)));
const OLD_BASE = new Set(WORKTREE.map((name) => join(DOMAIN, name)));
const SOURCE_PATH_RE = new RegExp(`(?:^|[^A-Za-z0-9_])(?:src/)?domain/(?:${WORKTREE.join("|")})(?:\\.(?:ts|js))?(?![A-Za-z0-9_.-])`, "gm");
const RELATIVE_PATH_RE = /\.\.?\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+/g;
const STRING_ESCAPE_RE = /\\[^'"\\bfnrtv]/;
const mentionsMoved = (text: string): boolean => WORKTREE.some((name) => text.includes(name));

/** Inspect literal module references, including import types, dynamic imports, require, and vi.mock. */
function oldReferences(file: string, text: string): string[] {
  if (!mentionsMoved(text) && !STRING_ESCAPE_RE.test(text)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
  const hits: string[] = [];
  function record(node: ts.Node): void {
    if (ts.isStringLiteralLike(node) && node.text.startsWith(".") && OLD.has(resolve(dirname(file), node.text))) {
      hits.push(node.text);
    }
  }
  function visit(node: ts.Node): void {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) record(node.moduleSpecifier);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) record(node.argument.literal);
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
    const target = resolve(dirname(file), match[0]);
    const base = target.replace(/\.(?:ts|js)$/, "");
    if (OLD_BASE.has(base)) hits.push(match[0]);
  }
  return hits;
}

describe("domain/worktree/ bounded context folder census", () => {
  it("moves the 3 pure worktree rule modules into domain/worktree/ with zero root shims or old-path references", () => {
    expect(WORKTREE).toHaveLength(3);
    for (const name of WORKTREE) {
      expect(existsSync(join(DOMAIN, `${name}.ts`)), name).toBe(false);
      expect(existsSync(join(DOMAIN, "worktree", `${name}.ts`)), name).toBe(true);
    }
  });

  it("has no tracked AST or text reference to an old domain/worktree-* root path outside CHANGELOG.md", () => {
    const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
    const files = tracked.filter((file) => file !== "CHANGELOG.md");
    expect(files.length).toBeGreaterThan(1000);
    let textFiles = 0;
    const offenders = files.flatMap((file) => {
      const absolute = join(ROOT, file);
      if (!existsSync(absolute)) return [];
      const bytes = readFileSync(absolute);
      if (bytes.includes(0) || !isUtf8(bytes)) return [];
      textFiles++;
      const text = bytes.toString("utf8");
      const references = oldTextReferences(absolute, text);
      if (/\.tsx?$/.test(file)) references.push(...oldReferences(absolute, text));
      return references.map((path) => `${relative(ROOT, absolute)}: ${path}`);
    });
    console.log(`worktree old-path census: tracked=${String(tracked.length)} scanned=${String(files.length)} text=${String(textFiles)} binary=${String(files.length - textFiles)}`);
    expect(textFiles).toBeGreaterThan(1000);
    expect(offenders).toEqual([]);
  });

  it("detects planted old-path module references and accepts domain/worktree/, CLI worktree-gc, and surface imports", () => {
    const fixture = join(DOMAIN, "fixture.ts");
    const oldGc = "./worktree-" + "gc.js";
    const oldCls = "./worktree-" + "process-classification.js";
    const oldRem = "./worktree-" + "removal.js";
    expect(
      oldReferences(
        fixture,
        `import "${oldGc}"; export * from "${oldCls}"; type T = import("${oldRem}").KeepReason; void import("${oldGc}"); vi.mock("${oldRem}");`,
      ),
    ).toHaveLength(5);
    expect(
      oldReferences(
        fixture,
        'import "./worktree/worktree-gc.js"; import "./worktree/worktree-process-classification.js"; import "./worktree/worktree-removal.js"; import "@openrig/daemon/worktree-removal";',
      ),
    ).toEqual([]);
    const escaped = 'import "./worktree' + String.fromCharCode(92) + 'u002dremoval.js";';
    expect(oldReferences(fixture, escaped)).toEqual(["./worktree-removal.js"]);
  });

  it("detects non-TypeScript imports and source paths, and accepts domain/worktree/, packages/cli/src/worktree-gc.ts, and @openrig/daemon/worktree-removal", () => {
    const fixture = join(ROOT, "scripts", "probe.mjs");
    const oldImport = "../packages/daemon/src/" + "domain/" + "worktree-gc.js";
    const oldSource = "packages/daemon/src/" + "domain/" + "worktree-removal.ts";
    expect(oldTextReferences(fixture, `import "${oldImport}";`)).not.toEqual([]);
    expect(oldTextReferences(fixture, `readFileSync("${oldSource}");`)).not.toEqual([]);
    expect(oldTextReferences(fixture, `import "${oldImport.slice(0, -3)}";`)).not.toEqual([]);
    expect(oldTextReferences(fixture, 'import "../packages/daemon/src/domain/worktree/worktree-gc.js";')).toEqual([]);
    expect(oldTextReferences(fixture, 'readFileSync("packages/cli/src/worktree-gc.ts");')).toEqual([]);
    expect(oldTextReferences(fixture, 'import "@openrig/daemon/worktree-removal";')).toEqual([]);
  });
});
