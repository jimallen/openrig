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
  const visit = (node: ts.Node, composing = false, inOwner = false): void => {
    const owner = inOwner || (file === "packages/daemon/src/domain/session-name.ts" && ts.isFunctionDeclaration(node) && node.name?.text === "composeSeatName");
    const template = composing || (ts.isTemplateExpression(node) && node.getText(sf).includes("@"));
    if (!owner && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const [from, to] = node.arguments;
      const allDots = method === "replace" && !!from && ts.isRegularExpressionLiteral(from) && from.text === "/\\./g";
      const allLiteralDots = method === "replaceAll" && !!from && ts.isStringLiteral(from) && from.text === ".";
      const dash = !!to && ts.isStringLiteral(to) && to.text === "-";
      const logical = /(?:logical_?id|logicalId)$/i.test(node.expression.expression.getText(sf));
      if ((allDots || allLiteralDots) && dash && (template || logical)) findings.push(`${file}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`);
    }
    ts.forEachChild(node, (child) => visit(child, template, owner));
  };
  visit(sf);
  return findings;
}

describe("seat composition census", () => {
  it("the detector reaches a hand-built logical-id template and a fake matcher but ignores host normalization", () => {
    const example = 'const x = `${row.logical_id.replace(/\\./g, "-")}@${rig}`;';
    expect(handBuilt(example, "control.ts")).toHaveLength(1);
    expect(handBuilt('node.logicalId.replaceAll(".", "-") === member', "control.ts")).toHaveLength(1);
    expect(handBuilt('hostname.replace(/\\./g, "-")', "control.ts")).toEqual([]);
  });
  it("keeps the legacy first-dot exception explicit", () => {
    expect(legacyFirstDotExceptions).toHaveLength(1);
    for (const item of legacyFirstDotExceptions) {
      expect(item.reason).toContain("workspaces-sosy");
      expect(readFileSync(path.join(repo, item.file), "utf8")).toContain("seatMemberOf");
    }
  });
  it("finds no hand-built all-dot seat composition across the source population", () => {
    const files = execFileSync("git", ["ls-files", "-z", "packages/*/src/**", "packages/daemon/test/helpers/in-memory-seats.ts"], { cwd: repo }).toString("utf8").split("\0").filter((f) => /\.[cm]?tsx?$/.test(f));
    const found = files.flatMap((file) => handBuilt(readFileSync(path.join(repo, file), "utf8"), file));
    console.log(`seat composition census: ${files.length} tracked source/helper files, ${found.length} hand-built sites`);
    expect(files.length).toBeGreaterThan(500);
    expect(found).toEqual([]);
  });
});
