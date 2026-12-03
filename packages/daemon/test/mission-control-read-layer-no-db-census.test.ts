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
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "MissionControlReadLayer") {
      count++;
      const argument = node.arguments?.[0];
      if (!argument || !ts.isObjectLiteralExpression(argument)) problems.push(`${file}: non-literal dependencies`);
      else for (const prop of argument.properties) {
        if (ts.isSpreadAssignment(prop)) problems.push(`${file}: spread dependencies`);
        else if (prop.name && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) && prop.name.text === "db") problems.push(`${file}: db dependency`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return { count, problems };
}

describe("mission-control read-layer database boundary", () => {
  it("keeps the database handle out of the service", () => {
    const service = readFileSync(join(daemon, "src/domain/mission-control/mission-control-read-layer.ts"), "utf8");
    expect(service).not.toMatch(/better-sqlite3|Database\.Database|\bdeps\.db\b/);
  });
  it("keeps database handles out of construction sites", () => {
    let count = 0;
    const problems: string[] = [];
    for (const file of [join(daemon, "src"), join(daemon, "test")].flatMap(filesIn)) {
      const source = readFileSync(file, "utf8");
      if (!source.includes("MissionControlReadLayer")) continue;
      const result = constructionProblems(source, relative(daemon, file));
      count += result.count;
      problems.push(...result.problems);
    }
    expect(count).toBeGreaterThan(0);
    expect(problems).toEqual([]);
  });

  it("detects a direct handle and an opaque dependency spread", () => {
    expect(constructionProblems("new MissionControlReadLayer({ db, ...other })", "probe.ts").problems).toHaveLength(2);
    expect(constructionProblems("new MissionControlReadLayer({ rigRepo })", "probe.ts").problems).toEqual([]);
  });
});
