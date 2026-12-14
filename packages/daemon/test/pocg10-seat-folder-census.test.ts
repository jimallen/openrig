// workspaces-pocg.10.23 (Hex T3i-seat-1): 6 pure seat policy/decision modules live in domain/seat/
// with zero root shims or old-path references across all tracked files.
import { execFileSync } from "node:child_process";
import { isUtf8 } from "node:buffer";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { censusTimeout } from "./helpers/wait-timeout.js";
// workspaces-8or4: this census costs 8.1 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(8_100) });

const ROOT = resolve(import.meta.dirname, "../../..");
const DOMAIN = join(ROOT, "packages/daemon/src/domain");
const SEAT_DIR = join(DOMAIN, "seat");
const MOVED = [
  "seat-beads-actor",
  "seat-git-editor",
  "seat-lifecycle-decisions",
  "seat-mcp-render",
  "seat-spec-apply",
  "seat-start-consent",
] as const;
const OLD_JS = new Set(MOVED.map((name) => join(DOMAIN, `${name}.js`)));
const OLD_BASE = new Set(MOVED.map((name) => join(DOMAIN, name)));
const SOURCE_PATH_RE = new RegExp(`(?:^|[^A-Za-z0-9_])(?:src/)?domain/(?:${MOVED.join("|")})(?:\\.(?:ts|js))?(?![A-Za-z0-9_.-])`, "gm");
const RELATIVE_PATH_RE = /\.\.?\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+/g;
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

describe("workspaces-pocg.10.23: pure seat policy/decision modules live in domain/seat/", () => {
  it("moves the 6 pure seat policy/decision modules into domain/seat/ with zero root shims or old-path references", () => {
    expect(MOVED).toHaveLength(6);
    for (const name of MOVED) {
      expect(existsSync(join(DOMAIN, `${name}.ts`)), `root file absent: ${name}`).toBe(false);
      const target = join(SEAT_DIR, `${name}.ts`);
      expect(existsSync(target), `seat file present: ${name}`).toBe(true);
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
      `pocg10-seat old-path census: tracked=${String(tracked.length)} scanned=${String(tracked.length)} text=${String(textFiles)} binary=${String(tracked.length - textFiles)}`,
    );
    expect(textFiles).toBeGreaterThan(1000);
    expect(offenders).toEqual([]);
  });

  it("positive control: detects planted AST and text old-path references", () => {
    const fixture = join(DOMAIN, "fixture.ts");
    const relActor = "./" + "seat-beads-actor.js";
    const relEditor = "./" + "seat-git-editor.js";
    const relDecisions = "./" + "seat-lifecycle-decisions.js";
    const relMcp = "./" + "seat-mcp-render.js";
    const relApply = "./" + "seat-spec-apply.js";
    const relConsent = "./" + "seat-start-consent.js";
    const snippet = [
      `import "${relActor}";`,
      `export * from "${relEditor}";`,
      `type T = import("${relDecisions}").Plan;`,
      `void import("${relMcp}");`,
      `vi.mock("${relApply}");`,
      `require("${relConsent}");`,
    ].join(" ");
    expect(oldReferences(fixture, snippet)).toHaveLength(6);

    const escaped = 'import "./seat' + String.fromCharCode(92) + 'u002dstart-consent.js";';
    expect(oldReferences(fixture, escaped)).toEqual([relConsent]);

    const probe = join(ROOT, "scripts", "probe.mjs");
    const oldImport = "../packages/daemon/src/" + "domain/" + "seat-lifecycle-decisions.js";
    const oldSource = "packages/daemon/src/" + "domain/" + "seat-start-consent.ts";
    expect(oldTextReferences(probe, `import "${oldImport}";`)).not.toEqual([]);
    expect(oldTextReferences(probe, `readFileSync("${oldSource}");`)).not.toEqual([]);
    expect(oldTextReferences(probe, `import "${oldImport.slice(0, -3)}";`)).not.toEqual([]);
  });

  it("negative control: accepts new domain/seat/ paths and unmoved root seat-* modules", () => {
    const fixture = join(DOMAIN, "fixture.ts");
    const lawful = [
      'import "./seat/seat-beads-actor.js";',
      'import "./seat/seat-git-editor.js";',
      'import "./seat/seat-lifecycle-decisions.js";',
      'import "./seat/seat-mcp-render.js";',
      'import "./seat/seat-spec-apply.js";',
      'import "./seat/seat-start-consent.js";',
      'import "./seat-lifecycle-service.js";',
    ].join("\n");
    expect(oldReferences(fixture, lawful)).toEqual([]);
    expect(oldTextReferences(fixture, lawful)).toEqual([]);

    const probe = join(ROOT, "scripts", "probe.mjs");
    expect(
      oldTextReferences(probe, 'import "../packages/daemon/src/domain/seat/seat-start-consent.js";'),
    ).toEqual([]);
  });
});
