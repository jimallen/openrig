import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const daemon = dirname(dirname(fileURLToPath(import.meta.url)));
function filesIn(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return filesIn(path);
    return /\.(?:ts|tsx)$/.test(entry.name) ? [path] : [];
  });
}
function constructionProblems(source: string, file: string): { count: number; problems: string[] } {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  let count = 0;
  const problems: string[] = [];
  function visit(node: ts.Node): void {
    if (
      (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "SnapshotCapturer") ||
      (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "composeSnapshotCapturer")
    ) {
      count++;
      let argument = node.arguments?.[0];
      if (argument && ts.isCallExpression(argument) && ts.isIdentifier(argument.expression) && argument.expression.text === "partial") argument = argument.arguments[0];
      if (!argument || !ts.isObjectLiteralExpression(argument)) problems.push(`${file}: non-literal dependencies`);
      else for (const prop of argument.properties) {
        if (ts.isSpreadAssignment(prop)) problems.push(`${file}: spread dependencies`);
        else if (prop.name && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) && ["rigRepo", "sessionRegistry"].includes(prop.name.text)) problems.push(`${file}: ${prop.name.text} dependency`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return { count, problems };
}

describe("image capturer unused repository dependencies", () => {
  it("keeps unused repository fields out of the capturer", () => {
    const source = readFileSync(join(daemon, "src/domain/agent-images/snapshot-capturer.ts"), "utf8");
    expect(source).not.toMatch(/\brigRepo\b|\bsessionRegistry\b|RigRepository|SessionRegistry/);
    const compositionSource = readFileSync(join(daemon, "src/adapters/sqlite-snapshot-capturer-composition.ts"), "utf8");
    expect(compositionSource).toContain("sqliteConnectionOf(deps.sessionNames).sharesConnectionWith");
  });
  it("keeps unused repositories out of direct construction sites", () => {
    let count = 0;
    const problems: string[] = [];
    for (const file of [join(daemon, "src"), join(daemon, "test")].flatMap(filesIn)) {
      const source = readFileSync(file, "utf8");
      if (!source.includes("SnapshotCapturer")) continue;
      const result = constructionProblems(source, relative(daemon, file));
      count += result.count;
      problems.push(...result.problems);
    }
    expect(count).toBeGreaterThanOrEqual(6);
    expect(problems).toEqual([]);
  });
  it("detects both unused fields and opaque spreads", () => {
    expect(constructionProblems("new SnapshotCapturer({ rigRepo, sessionRegistry: other, ...rest })", "probe.ts").problems).toHaveLength(3);
    expect(constructionProblems("new SnapshotCapturer({ db, sessionNames })", "probe.ts").problems).toEqual([]);
  });
});
