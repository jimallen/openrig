import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../src/", import.meta.url));
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
  entry.isDirectory() ? walk(path.join(dir, entry.name)) : entry.isFile() && entry.name.endsWith(".ts") ? [path.join(dir, entry.name)] : []);

it("every production transport and orchestrator construction carries seat history from startup", () => {
  const sites: string[] = [];
  const failures: string[] = [];
  const files = walk(ROOT);
  expect(files.length).toBeGreaterThan(500);
  for (const file of files) {
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const rel = path.relative(ROOT, file).split(path.sep).join("/");
    const visit = (node: ts.Node): void => {
      if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && ts.isIdentifier(node.expression)
        && ((ts.isNewExpression(node) && node.expression.text === "SessionTransport")
          || (ts.isCallExpression(node) && ["composeRestoreOrchestrator", "composeStartupOrchestrator", "composeSessionTransport"].includes(node.expression.text)))) {
        const name = node.expression.text;
        sites.push(`${rel}:${name}`);
        const opts = node.arguments?.[name === "composeStartupOrchestrator" || name === "composeSessionTransport" ? 1 : 0];
        if (!opts || !ts.isObjectLiteralExpression(opts)) { failures.push(`${rel}:${name}: no literal options`); }
        else {
          const properties = opts.properties.filter((p) => p.name?.getText(source) === "seatHistory");
          const property = properties[0];
          const expected = rel === "startup.ts" ? "seatHistory" : ["adapters/sqlite-restore-composition.ts", "adapters/sqlite-lifecycle-a-composition.ts", "adapters/sqlite-session-transport-composition.ts"].includes(rel) ? "deps.seatHistory" : "<unreviewed>";
          const value = property && ts.isShorthandPropertyAssignment(property) ? property.name.text
            : property && ts.isPropertyAssignment(property) ? property.initializer.getText(source) : "<missing>";
          if (properties.length !== 1 || value !== expected) failures.push(`${rel}:${name}: ${value}, expected one ${expected}`);
          const index = property ? opts.properties.indexOf(property) : -1;
          if (index >= 0 && opts.properties.slice(index + 1).some(ts.isSpreadAssignment)) failures.push(`${rel}:${name}: later spread can override history`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  expect(sites.sort()).toEqual([
    "adapters/sqlite-lifecycle-a-composition.ts:composeSessionTransport",
    "adapters/sqlite-restore-composition.ts:composeStartupOrchestrator",
    "adapters/sqlite-session-transport-composition.ts:SessionTransport",
    "startup.ts:composeRestoreOrchestrator",
    "startup.ts:composeSessionTransport",
    "startup.ts:composeStartupOrchestrator",
  ]);
  expect(failures).toEqual([]);
  const startupPath = path.join(ROOT, "startup.ts");
  const startup = ts.createSourceFile(startupPath, readFileSync(startupPath, "utf8"), ts.ScriptTarget.Latest, true);
  const bindings: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "seatHistory") bindings.push(node.initializer?.getText(startup) ?? "<missing>");
    ts.forEachChild(node, visit);
  };
  visit(startup);
  expect(bindings).toEqual(["new SqliteSeatHistoryFacts(db)"]);
});
