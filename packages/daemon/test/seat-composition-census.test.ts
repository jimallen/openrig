import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { composeSeatNameSql } from "../src/adapters/sqlite-seat-name-sql.js";

import { censusTimeout } from "./helpers/wait-timeout.js";
// workspaces-8or4: this census costs 9.4 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(9_400) });

const repo = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const legacyFirstDotExceptions = [{ file: "packages/daemon/src/domain/seat-destination.ts", reason: "Existing first-dot destination grammar is separately decided by workspaces-sosy; valid pod/member identifiers have one separator." }];

function handBuilt(source: string, file: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const findings: string[] = [];
  const counts: Map<string, number> = new Map();
  const report = (node: ts.Node): void => {
    const digest = createHash("sha256").update(node.getText(sf)).digest("hex").slice(0, 16);
    const key = `${file}:${digest}`;
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    findings.push(`${key}#${count}`);
  };
  const dotFold = (n: ts.Node): boolean => {
    if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression)) return false;
    const [from, to] = n.arguments;
    if (n.expression.name.text === "replace" && from && ts.isRegularExpressionLiteral(from) && from.text === "/\\./g" && to && ts.isStringLiteral(to) && to.text === "-") return true;
    if (n.expression.name.text === "replaceAll" && from && ts.isStringLiteral(from) && from.text === "." && to && ts.isStringLiteral(to) && to.text === "-") return true;
    if (n.expression.name.text !== "join" || !from || !ts.isStringLiteral(from) || from.text !== "-") return false;
    const split = n.expression.expression;
    if (!ts.isCallExpression(split) || !ts.isPropertyAccessExpression(split.expression) || split.expression.name.text !== "split" || split.arguments.length !== 1) return false;
    const [argument] = split.arguments;
    return !!argument && ts.isStringLiteral(argument) && argument.text === ".";
  };
  const logicalName = /^(?:logical_?id|logicalId)$/i;
  const scan = (scope: ts.Node): void => {
    const tainted: Set<string> = new Set();
    const taints = (node: ts.Node): boolean => {
      let found = false;
      const visit = (n: ts.Node): void => {
        if (dotFold(n) || (ts.isIdentifier(n) && (logicalName.test(n.text) || tainted.has(n.text)))) found = true;
        if (!found) ts.forEachChild(n, visit);
      };
      visit(node);
      return found;
    };
    for (let pass = 0; pass < 4; pass++) {
      const propagate = (n: ts.Node): void => {
        if (n !== scope && ts.isFunctionLike(n)) return;
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && taints(n.initializer)) tainted.add(n.name.text);
        if (ts.isForOfStatement(n) && taints(n.expression) && ts.isVariableDeclarationList(n.initializer)) {
          for (const declaration of n.initializer.declarations) if (ts.isIdentifier(declaration.name)) tainted.add(declaration.name.text);
        }
        if (ts.isBinaryExpression(n) && ts.isIdentifier(n.left) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment && taints(n.right)) tainted.add(n.left.text);
        ts.forEachChild(n, propagate);
      };
      propagate(scope);
    }
    const visit = (node: ts.Node, inOwner = false): void => {
      if (node !== scope && ts.isFunctionLike(node)) { scan(node); return; }
      const owner = inOwner || (file === "packages/daemon/src/domain/session-name.ts" && ts.isFunctionDeclaration(node) && node.name?.text === "composeSeatName");
      if (!owner && ts.isTemplateExpression(node)) {
        const spans = node.templateSpans;
        if (spans.some((span, index) => taints(span.expression) && span.literal.text.includes("@") && spans.length > index + 1)) report(node);
      }
      if (!owner && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken && !(ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind === ts.SyntaxKind.PlusToken)) {
        const parts: ts.Expression[] = [];
        const flatten = (expr: ts.Expression): void => { if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) { flatten(expr.left); flatten(expr.right); } else parts.push(expr); };
        flatten(node);
        const at = parts.findIndex((part) => ts.isStringLiteral(part) && part.text.includes("@"));
        if (at > 0 && parts.slice(0, at).some(taints) && parts.length > at + 1) report(node);
      }
      if (!owner && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const [from, to] = node.arguments;
        const fold = (node.expression.name.text === "replace" && !!from && ts.isRegularExpressionLiteral(from) && from.text === "/\\./g") || (node.expression.name.text === "replaceAll" && !!from && ts.isStringLiteral(from) && from.text === ".");
        const parent = node.parent;
        const comparedToMember = ts.isBinaryExpression(parent) && [ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(parent.operatorToken.kind)
          && /\b(member|seat)\b|\bname\.slice\s*\(/i.test((parent.left === node ? parent.right : parent.left).getText(sf));
        if (fold && !!to && ts.isStringLiteral(to) && to.text === "-" && taints(node.expression.expression) && comparedToMember) report(node);
      }
      ts.forEachChild(node, (child) => visit(child, owner));
    };
    visit(scope);
  };
  scan(sf);
  return findings;
}

function sqlCompositions(source: string, file: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const hits: string[] = [];
  const buildsString = /\|\||\b(?:printf|format|concat)\s*\(/i;
  // Parse arguments so a changed replacement (including an SQL expression)
  // cannot evade the census, and commas inside nested calls stay in their argument.
  const replacements = (sql: string): number[] => {
    const positions: number[] = [];
    const calls = /\breplace\s*\(/gi;
    for (const match of sql.matchAll(calls)) {
      let depth = 1;
      let quote = "";
      let start = (match.index ?? 0) + match[0].length;
      const args: string[] = [];
      for (let i = start; i < sql.length; i++) {
        const char = sql[i]!;
        if (quote) {
          if (char === quote && sql[i + 1] === quote) i++;
          else if (char === quote) quote = "";
        } else if (char === "'" || char === '"') quote = char;
        else if (char === "(") depth++;
        else if (char === ")") {
          depth--;
          if (depth === 0) { args.push(sql.slice(start, i).trim()); break; }
        } else if (char === "," && depth === 1) {
          args.push(sql.slice(start, i).trim());
          start = i + 1;
        }
      }
      if (args.length === 3 && (/logical_?id/i.test(args[0]!) || /^["']\.["']$/.test(args[1]!))) positions.push(match.index ?? 0);
    }
    return positions;
  };
  const scan = (text: string, node: ts.Node): void => {
    let start = 0;
    let quote = "";
    const statement = (end: number): void => {
      const sql = text.slice(start, end);
      if (sql.includes("@") && buildsString.test(sql)) {
        for (const position of replacements(sql)) hits.push(`${file}:${sf.getLineAndCharacterOfPosition(node.getStart(sf) + start + position).line + 1}`);
      }
      start = end + 1;
    };
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (quote) {
        if (char === quote && text[i + 1] === quote) i++;
        else if (char === quote) quote = "";
      } else if (char === "'" || char === '"') quote = char;
      else if (char === ";") statement(i);
    }
    statement(text.length);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
      scan(ts.isTemplateExpression(node) ? node.getText(sf) : node.text, node);
      if (ts.isTemplateExpression(node)) return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

describe("seat composition census", () => {
  it("the detector reaches a hand-built logical-id template and a fake matcher but ignores host normalization", () => {
    const example = 'const x = `${row.logical_id.replace(/\\./g, "-")}@${rig}`;';
    expect(handBuilt(example, "control.ts").length).toBeGreaterThan(0);
    expect(handBuilt('node.logicalId.replaceAll(".", "-") === member', "control.ts")).toHaveLength(1);
    expect(handBuilt('node.logicalId.replaceAll(".", "-") === name.slice(0, at)', "control.ts")).toHaveLength(1);
    expect(handBuilt('hostname.replace(/\\./g, "-")', "control.ts")).toEqual([]);
  });
  it("detects address shape across split, loop, regex, concatenation and a would-be widened exemption", () => {
    const probes = [
      'function f(logicalId: string, rigName: string) { return `${logicalId.split(".").join("-")}@${rigName}`; }',
      'function f(logicalId: string, rigName: string) { let member = ""; for (const c of logicalId) member += c === "." ? "-" : c; return member + "@" + rigName; }',
      'function f(logicalId: string, rigName: string) { return `${logicalId.replace(/\\./g, "-")}@${rigName}`; }',
      'function f(logicalId: string, rigName: string) { return logicalId + "@" + rigName; }',
      'function f(logicalId: string, r: string) { return `${logicalId}@${r}`; }',
    ];
    for (const source of probes) expect(handBuilt(source, "packages/daemon/src/domain/rig-lifecycle-service.ts"), source).not.toEqual([]);
  });
  it("detects split/join on an arbitrary input name", () => {
    expect(handBuilt('export function probeSeatAddress(id: string, rigName: string) { return `${id.split(".").join("-")}@${rigName}`; }', "control.ts")).not.toEqual([]);
  });
  it("detects replaceAll on a different arbitrary input name", () => {
    expect(handBuilt('function f(value: string, rig: string) { return `${value.replaceAll(".", "-")}@${rig}`; }', "control.ts")).not.toEqual([]);
  });
  it("detects a SQL-composed address but not an unrelated dot fold", () => {
    expect(sqlCompositions(`const sql = "SELECT replace(n.id, '.', '-') || '@' || r.name FROM nodes n JOIN rigs r";`, "control.ts")).not.toEqual([]);
    expect(handBuilt('const file = name.replaceAll(".", "-");', "control.ts")).toEqual([]);
    expect(handBuilt('const file = logicalId.replaceAll(".", "-");', "control.ts")).toEqual([]);
  });
  it("detects a drifting hand-built logical seat SQL composition", () => {
    const file = "packages/daemon/src/adapters/sqlite-guard-node-targets.ts";
    const source = readFileSync(path.join(repo, file), "utf8");
    const expression = '${composeSeatNameSql("n.logical_id", "r.name")}';
    const mutant = source.replace(expression, "replace(n.logical_id, '.', '_') || '@' || r.name");
    expect(mutant).not.toBe(source);
    expect(sqlCompositions(mutant, file)).toHaveLength(1);
  });
  it("detects SQL address building anywhere in the same statement", () => {
    const statements = [
      "SELECT printf('%s@%s', REPLACE(n.id, '.', '-'), r.name)",
      "SELECT format('%s@%s', REPLACE(n.id, '.', '-'), r.name)",
      "SELECT concat(REPLACE(n.id, '.', '-'), '@', r.name)",
      "SELECT REPLACE(n.id, '.', '-') || '@' || r.name",
    ];
    for (const sql of statements) expect(sqlCompositions(`const q = ${JSON.stringify(sql)};`, "control.ts"), sql).toHaveLength(1);
    expect(sqlCompositions(`const q = "SELECT REPLACE(n.id, '.', '-'); SELECT '@' || name";`, "control.ts")).toEqual([]);
    expect(sqlCompositions(`const q = "SELECT REPLACE(n.id, '.', '-'), '@'";`, "control.ts")).toEqual([]);
    expect(sqlCompositions(`const q = "SELECT printf('%s;@%s', REPLACE(n.id, '.', '-'), r.name)";`, "control.ts")).toHaveLength(1);
    expect(sqlCompositions(`const q = "SELECT REPLACE(a, '.', '-') || '@' || REPLACE(b, '.', '-')";`, "control.ts")).toHaveLength(2);
    for (const replacement of ["'_'", "''", "char(45)", "?", "coalesce('_', '-')"]) {
      const sql = `SELECT replace(n.logical_id, '.', ${replacement}) || '@' || r.name`;
      expect(sqlCompositions(`const q = ${JSON.stringify(sql)};`, "control.ts"), sql).toHaveLength(1);
    }
    expect(sqlCompositions(`const q = "SELECT replace(n.logical_id, 'x', 'y') || '@' || r.name";`, "control.ts")).toHaveLength(1);
    expect(sqlCompositions(`const q = "SELECT replace(host, 'x', 'y') || '@' || r.name";`, "control.ts")).toEqual([]);
  });
  it("keeps the legacy first-dot exception explicit", () => {
    expect(legacyFirstDotExceptions.map((item) => item.file)).toEqual(["packages/daemon/src/domain/seat-destination.ts"]);
    for (const item of legacyFirstDotExceptions) {
      expect(item.reason).toContain("workspaces-sosy");
      expect(readFileSync(path.join(repo, item.file), "utf8")).toContain("seatMemberOf");
    }
  });
  it("the only address-shaped expressions are the explicitly pinned existing logical references", () => {
    const files = execFileSync("git", ["ls-files", "-z", "packages/*/src/**", "packages/daemon/test/helpers/in-memory-seats.ts"], { cwd: repo }).toString("utf8").split("\0").filter((f) => /\.[cm]?tsx?$/.test(f));
    const found = files.flatMap((file) => handBuilt(readFileSync(path.join(repo, file), "utf8"), file));
    console.log(`seat composition census: ${files.length} tracked source/helper files, ${found.length} hand-built sites`, found);
    const sqlHits = files.flatMap((file) => sqlCompositions(readFileSync(path.join(repo, file), "utf8"), file));
    const canonicalSql = composeSeatNameSql("logical_id", "rig_name");
    expect(canonicalSql).toBe("replace(logical_id, '.', '-') || '@' || rig_name");
    expect(sqlCompositions(`const sql = ${JSON.stringify(canonicalSql)};`, "canonical.ts")).toHaveLength(1);
    const sqlByFile = Object.fromEntries([...new Set(sqlHits.map((hit) => hit.replace(/:\d+$/, "")))].map((file) => [file, sqlHits.filter((hit) => hit.startsWith(`${file}:`)).length]));
    console.log("seat composition census: SQL hits", sqlHits, "allowed SQL counts", sqlByFile);
    console.log("seat composition census: canonical rules", "domain/session-name.ts#composeSeatName", "adapters/sqlite-seat-name-sql.ts#composeSeatNameSql");
    expect(sqlByFile).toEqual({
      "packages/daemon/src/adapters/sqlite-seat-delivery-guard.ts": 2,
    });
    expect(files.length).toBeGreaterThan(500);
    expect(found).toEqual([
      'packages/cli/src/commands/seat.ts:d90ff6a0c79edb22#1',
      'packages/cli/src/commands/seat.ts:f8ec40645df9718d#1',
      'packages/cli/src/commands/seat.ts:f8ec40645df9718d#2',
      'packages/cli/src/commands/seat.ts:f8ec40645df9718d#3',
      'packages/cli/src/commands/seat.ts:ae14e4d16afd45f4#1',
      'packages/cli/src/commands/seat.ts:67aa4182ea5b9378#1',
      'packages/cli/src/commands/seat.ts:24d67ae8ae983f35#1',
      'packages/cli/src/commands/seat.ts:bd61668b9837c193#1',
      'packages/cli/src/commands/seat.ts:5cbdd68bec68ce83#1',
      'packages/cli/src/commands/seat.ts:d1b515d97ca0c2e7#1',
      'packages/cli/src/commands/seat.ts:2a8791deec90ceaa#1',
      'packages/cli/src/commands/seat.ts:3c6897d2c27bb760#1',
      'packages/cli/src/commands/seat.ts:c971edd3ef5d73b8#1',
      'packages/cli/src/commands/up.ts:7607d925f50a59f4#1',
      'packages/cli/src/fresh-seat-accept.ts:b0a519f9bd32a736#1',
      'packages/cli/src/fresh-seat-advice.ts:f0459c05ca96594b#1',
      'packages/daemon/src/adapters/restore-check-composition.ts:65fcd692fea6f74d#1',
      'packages/daemon/src/domain/active-occupant.ts:b0a519f9bd32a736#1',
      'packages/daemon/src/domain/health/health-detectors.ts:631af275b8535c83#1',
      'packages/daemon/src/domain/health/health-detectors.ts:631af275b8535c83#2',
      'packages/daemon/src/domain/mission-control/destinations.ts:bf8d6060c3f1345b#1',
      'packages/daemon/src/domain/own-startup-replay.ts:b7ba61af7c4761f8#1',
      'packages/daemon/src/domain/own-startup-replay.ts:b7ba61af7c4761f8#2',
      'packages/daemon/src/domain/restore-orchestrator.ts:00deb6c910d0b73f#1',
      'packages/daemon/src/domain/restore/restore-seat-gates.ts:b0a519f9bd32a736#1',
      'packages/daemon/src/domain/rig-lifecycle-service.ts:3603f948cf59f97c#1',
      // Human-readable logical seat references in conversation-size health notices.
      'packages/daemon/src/domain/seat-conversation-health.ts:36ef204b3064542a#1',
      'packages/daemon/src/domain/seat-conversation-health.ts:b308cde873b9ca6c#1',
      'packages/daemon/src/domain/seat-destination.ts:b0a519f9bd32a736#1',
      'packages/daemon/src/domain/seat-handover-service.ts:78da6d228168064e#1',
      'packages/daemon/src/domain/seat-handover-service.ts:3118052ef629913f#1',
      'packages/daemon/src/domain/seat-model-error-loop-notice.ts:6004cc88c080e0e4#1',
      'packages/daemon/src/domain/seat-model-error-loop-notice.ts:6004cc88c080e0e4#2',
      // Human-readable logical seat references in persona health notices.
      'packages/daemon/src/domain/seat-persona-health.ts:557d7947c1027445#1',
      'packages/daemon/src/domain/seat-persona-health.ts:55dcba6db72e8736#1',
      'packages/daemon/src/domain/seat-startup-source.ts:44385ad738d23b33#1',
      'packages/daemon/src/domain/seat-startup-source.ts:44385ad738d23b33#2',
      'packages/ui/src/lib/topology-activity.ts:cb5c1ec573e2650c#1',
    ]);
  });
});
