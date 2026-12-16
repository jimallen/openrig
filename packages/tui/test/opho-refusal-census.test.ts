import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

it("classifies all ten daemon transport boundaries and has no outside direct fetch", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "../src");
  const clientPath = join(root, "daemon-client.ts");
  const client = ts.createSourceFile(clientPath, readFileSync(clientPath, "utf8"), ts.ScriptTarget.Latest, true);
  const expected = ["openFleetEvents", "get", "post", "configBrowser", "readFile", "providerStatus", "usageAcrossHosts", "usageCost", "graphsSummary", "startupRequest"];
  const counts: Map<string, { fetch: number; classify: number }> = new Map();
  const visit = (node: ts.Node): void => {
    if (ts.isMethodDeclaration(node) && node.name && expected.includes(node.name.getText(client))) {
      const count = { fetch: 0, classify: 0 };
      const scan = (child: ts.Node): void => {
        if (ts.isCallExpression(child)) {
          const name = child.expression.getText(client);
          if (name === "this.fetchImpl" || name === "this.optionalFetchImpl" || name === "fetchImpl") count.fetch++;
          if (name === "this.checkRefusal") count.classify++;
        }
        ts.forEachChild(child, scan);
      };
      scan(node);
      counts.set(node.name.getText(client), count);
    }
    ts.forEachChild(node, visit);
  };
  visit(client);
  console.log(`TUI daemon route boundaries: ${String(counts.size)} / ${String(expected.length)}; page-read is the fetch wrapper`);
  expect([...counts.keys()].sort()).toEqual([...expected].sort());
  for (const name of expected) expect(counts.get(name), name).toEqual({ fetch: 1, classify: 1 });
  const direct: string[] = [];
  const scanDir = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) { scanDir(file); continue; }
      if (!entry.name.endsWith(".ts") || file === clientPath) continue;
      const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
      const scan = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "fetch") direct.push(relative(root, file));
        ts.forEachChild(node, scan);
      };
      scan(source);
    }
  };
  scanDir(root);
  expect(direct).toEqual([]);
});
