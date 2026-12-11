import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { censusTimeout } from "./helpers/wait-timeout.js";
// workspaces-8or4: this census costs 5.1 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(5_100) });

const daemon = fileURLToPath(new URL("..", import.meta.url));
const src = join(daemon, "src");
const domain = join(src, "domain");
const legacyHelpers = new Set(["legacy-latest-session-name-match", "legacy-session-name-matches"].map((name) => join(daemon, "test/helpers", name)));
const baseline = JSON.parse(readFileSync(join(daemon, "test/fixtures/session-name-legacy-caller-baseline.json"), "utf8")) as { revision: string; callers: string[]; existingQueries: Array<{ file: string; expression: string; reason: string }> };
const legacyModules = new Set(["latest-session-name-match", "session-name-matches"]);
const legacyFunctions = new Set(["findLatestSessionNameMatch", "findSessionNameMatches", "findBindingNodeLiveFirst", "findComposedSeatNodes", "isNodeInArchivedRig", "isSessionNameRunning", "resolveRunningSeat", "describeAmbiguousSessionName"]);

/** A runtime import or call to the retired SQL resolver is a boundary crossing. */
function retiredResolverUses(text: string): string[] {
  const source = ts.createSourceFile("probe.ts", text, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) &&
      legacyModules.has(node.moduleSpecifier.text.split("/").at(-1)?.replace(/\.[^.]+$/, "") ?? "") &&
      !(node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword)) hits.push("import");
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
      if (legacyFunctions.has(name)) hits.push(name);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return hits;
}

/** Resolve relative module paths from every production source to the retained test-only fixtures. */
function testHelperImports(text: string, file: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  function check(specifier: ts.Node | undefined): void {
    if (!specifier || !ts.isStringLiteral(specifier) || !specifier.text.startsWith(".")) return;
    const path = resolve(dirname(file), specifier.text);
    const extension = extname(path);
    const target = extension ? path.slice(0, -extension.length) : path;
    if (legacyHelpers.has(target)) hits.push("test-only resolver import");
  }
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) check(node.moduleSpecifier);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === "require"))) check(node.arguments[0]);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return hits;
}

function domainSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? domainSources(path) : /\.(?:[cm]?[jt]sx?)$/.test(entry.name) && !/\.d\.(?:[cm]?ts)$/.test(entry.name) ? [path] : [];
  });
}

describe("session-name resolver is outside the domain", () => {
  it("retired SQL resolver files no longer exist in the domain", () => {
    expect([...legacyModules].filter((name) => existsSync(join(domain, `${name}.ts`)))).toEqual([]);
  });
  it("scans the domain and refuses runtime imports or calls to the retired resolver", () => {
    const files = domainSources(domain);
    expect(files.length).toBeGreaterThan(500);
    const hits = files.flatMap((file) => retiredResolverUses(readFileSync(file, "utf8")).map((hit) => `${relative(dirname(domain), file)}: ${hit}`));
    expect(hits).toEqual([]);
  });
  it("scans all daemon production files for imports of the test-only resolver copies", () => {
    const files = domainSources(src);
    expect(files.length).toBeGreaterThan(1000);
    const hits = files.flatMap((file) => testHelperImports(readFileSync(file, "utf8"), file).map((hit) => `${relative(src, file)}: ${hit}`));
    expect(hits).toEqual([]);
  });
  it("resolves legacy helper imports from nested paths and different extensions", () => {
    const adapter = join(src, "adapters", "probe.ts");
    expect(testHelperImports('import { findLatestSessionNameMatch as old } from "../../test/helpers/legacy-latest-session-name-match.js";', adapter)).toEqual(["test-only resolver import"]);
    expect(testHelperImports('export * from "../../test/helpers/legacy-session-name-matches.ts";', adapter)).toEqual(["test-only resolver import"]);
    expect(testHelperImports('void import("../../test/helpers/legacy-session-name-matches");', adapter)).toEqual(["test-only resolver import"]);
    expect(testHelperImports('const old = require("../../../test/helpers/legacy-latest-session-name-match.mjs");', join(src, "domain", "sub", "probe.ts"))).toEqual(["test-only resolver import"]);
    expect(testHelperImports('// import "../../test/helpers/legacy-session-name-matches.js";', adapter)).toEqual([]);
  });
  it("detects legacy imports and calls while ignoring type imports and comments", () => {
    expect(retiredResolverUses('import { findLatestSessionNameMatch as old } from "./latest-session-name-match.js";')).toEqual(["import"]);
    expect(retiredResolverUses('void findLatestSessionNameMatch(db, name);')).toEqual(["findLatestSessionNameMatch"]);
    expect(retiredResolverUses('void legacy.describeAmbiguousSessionName(db, name, rows);')).toEqual(["describeAmbiguousSessionName"]);
    expect(retiredResolverUses('import type { SessionNameMatch } from "./session-name-matches.js"; // findLatestSessionNameMatch(db, name)')).toEqual([]);
  });
});

/** Scope: callers in the pinned pre-migration census. ClaudeNativeInbox.seatOf is an independently scoped
 * running-seat resolver (workspaces-r95d), and is not one of these callers. Activity's OMP
 * query is node-scoped to prevent another node receiving the resume token; it is allowed
 * exactly as written, rather than allowing all queries that mention a node. */
const OMP_NODE_QUERY = "SELECT id FROM sessions WHERE session_name = ? AND node_id = ? ORDER BY id DESC LIMIT 1";
function inlineNameResolution(text: string, allowed: readonly string[] = [], allowedExpressions: readonly string[] = []): string[] {
  const source = ts.createSourceFile("probe.ts", text, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "prepare") {
      const argument = node.arguments[0];
      const sql = argument && (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument)) ? argument.text
        : argument && ts.isTemplateExpression(argument) ? argument.head.text + argument.templateSpans.map((span) => span.literal.text).join(" ") : null;
      if (argument && sql !== null && /\bsessions\b/i.test(sql) && /\b(?:where|and)\s+(?:\w+\.)?session_name\s*=/i.test(sql) &&
        !allowed.includes(sql) && !allowedExpressions.includes(argument.getText(source))) hits.push("inline session-name SQL");
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return hits;
}

describe("migrated callers do not rebuild session-name SQL", () => {
  it("checks every original resolver caller from the pinned pre-migration census", () => {
    expect(baseline.revision).toBe("0f9d0b24d");
    expect(baseline.callers).toHaveLength(16);
    const hits = baseline.callers.flatMap((file) => inlineNameResolution(readFileSync(join(daemon, file), "utf8"),
      file === "src/domain/agent-activity-store.ts" ? [OMP_NODE_QUERY] : [],
      baseline.existingQueries.filter((query) => query.file === file).map((query) => query.expression)).map((hit) => `${file}: ${hit}`));
    expect(hits).toEqual([]);
  });
  it("keeps each pre-existing unrelated query's exact expression and recorded reason", () => {
    expect(baseline.existingQueries).toHaveLength(10);
    for (const query of baseline.existingQueries) {
      expect(query.reason.length).toBeGreaterThan(10);
      expect(readFileSync(join(daemon, query.file), "utf8").split(query.expression)).toHaveLength(2);
    }
  });
  it("detects a direct name lookup, but permits id lookup and a comment", () => {
    expect(inlineNameResolution('db.prepare(`SELECT id FROM sessions s WHERE s.session_name = ?`).get(name)')).toEqual(["inline session-name SQL"]);
    expect(inlineNameResolution('db.prepare(`SELECT id FROM sessions s WHERE s.session_name = ? ${suffix}`).get(name)')).toEqual(["inline session-name SQL"]);
    expect(inlineNameResolution('db.prepare("SELECT id FROM sessions WHERE id = ?").get(id)')).toEqual([]);
    expect(inlineNameResolution(`db.prepare(${JSON.stringify(OMP_NODE_QUERY)}).get(name, node)`, [OMP_NODE_QUERY])).toEqual([]);
    expect(inlineNameResolution(`db.prepare(${JSON.stringify(OMP_NODE_QUERY.replace("DESC", "ASC"))}).get(name, node)`, [OMP_NODE_QUERY])).toEqual(["inline session-name SQL"]);
    expect(inlineNameResolution('db.prepare("SELECT id FROM sessions WHERE session_name = ? AND node_id = ?").get(name, node)')).toEqual(["inline session-name SQL"]);
    expect(inlineNameResolution('// db.prepare("SELECT id FROM sessions WHERE session_name = ?")')).toEqual([]);
  });
});
