import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const domain = fileURLToPath(new URL("../src/domain", import.meta.url));
const legacyModules = new Set(["latest-session-name-match", "session-name-matches"]);
const legacyFunctions = new Set(["findLatestSessionNameMatch", "findSessionNameMatches", "findBindingNodeLiveFirst", "findComposedSeatNodes", "isNodeInArchivedRig", "isSessionNameRunning", "resolveRunningSeat", "describeAmbiguousSessionName"]);

/** A runtime import or call to the retired SQL resolver is a boundary crossing. */
function retiredResolverUses(text: string): string[] {
  const source = ts.createSourceFile("probe.ts", text, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) &&
      legacyModules.has(node.moduleSpecifier.text.split("/").at(-1)?.replace(/\.js$/, "") ?? "") &&
      !node.importClause?.isTypeOnly) hits.push("import");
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

function domainSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? domainSources(path) : entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts") ? [path] : [];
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
  it("detects legacy imports and calls while ignoring type imports and comments", () => {
    expect(retiredResolverUses('import { findLatestSessionNameMatch as old } from "./latest-session-name-match.js";')).toEqual(["import"]);
    expect(retiredResolverUses('void findLatestSessionNameMatch(db, name);')).toEqual(["findLatestSessionNameMatch"]);
    expect(retiredResolverUses('void legacy.describeAmbiguousSessionName(db, name, rows);')).toEqual(["describeAmbiguousSessionName"]);
    expect(retiredResolverUses('import type { SessionNameMatch } from "./session-name-matches.js"; // findLatestSessionNameMatch(db, name)')).toEqual([]);
  });
});

/** Scope: the two migrated callers. ClaudeNativeInbox.seatOf is an independently scoped
 * running-seat resolver (workspaces-r95d), and is not one of these callers. Activity's OMP
 * query is node-scoped to prevent another node receiving the resume token; it is allowed
 * exactly as written, rather than allowing all queries that mention a node. */
const OMP_NODE_QUERY = "SELECT id FROM sessions WHERE session_name = ? AND node_id = ? ORDER BY id DESC LIMIT 1";
function inlineNameResolution(text: string, allowed: readonly string[] = []): string[] {
  const source = ts.createSourceFile("probe.ts", text, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "prepare") {
      const argument = node.arguments[0];
      if (argument && (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument)) &&
        /\bsessions\b/i.test(argument.text) && /\b(?:where|and)\s+(?:\w+\.)?session_name\s*=/i.test(argument.text) &&
        !allowed.includes(argument.text)) hits.push("inline session-name SQL");
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return hits;
}

describe("migrated callers do not rebuild session-name SQL", () => {
  it.each(["agent-activity-store.ts", "rig-mode/operating-posture.ts"])("%s delegates session-name resolution", (file) => {
    expect(inlineNameResolution(readFileSync(join(domain, file), "utf8"), file === "agent-activity-store.ts" ? [OMP_NODE_QUERY] : [])).toEqual([]);
  });
  it("detects a direct name lookup, but permits id lookup and a comment", () => {
    expect(inlineNameResolution('db.prepare(`SELECT id FROM sessions s WHERE s.session_name = ?`).get(name)')).toEqual(["inline session-name SQL"]);
    expect(inlineNameResolution('db.prepare("SELECT id FROM sessions WHERE id = ?").get(id)')).toEqual([]);
    expect(inlineNameResolution(`db.prepare(${JSON.stringify(OMP_NODE_QUERY)}).get(name, node)`, [OMP_NODE_QUERY])).toEqual([]);
    expect(inlineNameResolution('db.prepare("SELECT id FROM sessions WHERE session_name = ? AND node_id = ?").get(name, node)')).toEqual(["inline session-name SQL"]);
    expect(inlineNameResolution('// db.prepare("SELECT id FROM sessions WHERE session_name = ?")')).toEqual([]);
  });
});
