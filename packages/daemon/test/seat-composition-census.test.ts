import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const repo = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const legacyFirstDotExceptions = [{ file: "packages/daemon/src/domain/seat-destination.ts", reason: "Existing first-dot destination grammar is separately decided by workspaces-sosy; valid pod/member identifiers have one separator." }];

function handBuilt(source: string, file: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const findings: string[] = [];
  const logicalName = /^(?:logical_?id|logicalId)$/i;
  const scan = (scope: ts.Node): void => {
    const tainted = new Set<string>();
    const taints = (node: ts.Node): boolean => {
      let found = false;
      const visit = (n: ts.Node): void => {
        if (ts.isIdentifier(n) && (logicalName.test(n.text) || tainted.has(n.text))) found = true;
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
        if (spans.some((span, index) => taints(span.expression) && span.literal.text.includes("@") && spans.length > index + 1)) findings.push(`${file}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`);
      }
      if (!owner && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken && !(ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind === ts.SyntaxKind.PlusToken)) {
        const parts: ts.Expression[] = [];
        const flatten = (expr: ts.Expression): void => { if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) { flatten(expr.left); flatten(expr.right); } else parts.push(expr); };
        flatten(node);
        const at = parts.findIndex((part) => ts.isStringLiteral(part) && part.text.includes("@"));
        if (at > 0 && parts.slice(0, at).some(taints) && parts.length > at + 1) findings.push(`${file}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`);
      }
      if (!owner && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const [from, to] = node.arguments;
        const fold = (node.expression.name.text === "replace" && !!from && ts.isRegularExpressionLiteral(from) && from.text === "/\\./g") || (node.expression.name.text === "replaceAll" && !!from && ts.isStringLiteral(from) && from.text === ".");
        if (fold && !!to && ts.isStringLiteral(to) && to.text === "-" && taints(node.expression.expression)) findings.push(`${file}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`);
      }
      ts.forEachChild(node, (child) => visit(child, owner));
    };
    visit(scope);
  };
  scan(sf);
  return [...new Set(findings)];
}

describe("seat composition census", () => {
  it("the detector reaches a hand-built logical-id template and a fake matcher but ignores host normalization", () => {
    const example = 'const x = `${row.logical_id.replace(/\\./g, "-")}@${rig}`;';
    expect(handBuilt(example, "control.ts")).toHaveLength(1);
    expect(handBuilt('node.logicalId.replaceAll(".", "-") === member', "control.ts")).toHaveLength(1);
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
    expect(files.length).toBeGreaterThan(500);
    expect(found).toEqual([
      'packages/cli/src/commands/seat.ts:340',
      'packages/cli/src/commands/seat.ts:789',
      'packages/cli/src/commands/seat.ts:830',
      'packages/cli/src/commands/seat.ts:874',
      'packages/cli/src/commands/seat.ts:921',
      'packages/cli/src/commands/seat.ts:984',
      'packages/cli/src/commands/seat.ts:987',
      'packages/cli/src/commands/seat.ts:1087',
      'packages/cli/src/commands/seat.ts:1240',
      'packages/cli/src/commands/seat.ts:1242',
      'packages/cli/src/commands/seat.ts:1279',
      'packages/cli/src/commands/seat.ts:1516',
      'packages/cli/src/commands/seat.ts:1527',
      'packages/cli/src/commands/up.ts:586',
      'packages/cli/src/fresh-seat-accept.ts:43',
      'packages/cli/src/fresh-seat-advice.ts:19',
      'packages/daemon/src/domain/active-occupant.ts:208',
      'packages/daemon/src/domain/health/health-detectors.ts:436',
      'packages/daemon/src/domain/health/health-detectors.ts:459',
      'packages/daemon/src/domain/mission-control/destinations.ts:58',
      'packages/daemon/src/domain/own-startup-replay.ts:162',
      'packages/daemon/src/domain/own-startup-replay.ts:172',
      'packages/daemon/src/domain/restore-orchestrator.ts:1262',
      'packages/daemon/src/domain/restore-seat-gates.ts:28',
      'packages/daemon/src/domain/rig-lifecycle-service.ts:523',
      'packages/daemon/src/domain/seat-destination.ts:63',
      'packages/daemon/src/domain/seat-handover-service.ts:830',
      'packages/daemon/src/domain/seat-handover-service.ts:1373',
      'packages/daemon/src/domain/seat-model-error-loop-notice.ts:137',
      'packages/daemon/src/domain/seat-model-error-loop-notice.ts:158',
      'packages/daemon/src/domain/seat-startup-source.ts:437',
      'packages/daemon/src/domain/seat-startup-source.ts:443',
      'packages/daemon/src/routes/restore-check.ts:300',
      'packages/ui/src/lib/topology-activity.ts:135',
    ]);
  });
});
