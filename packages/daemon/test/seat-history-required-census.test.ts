import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../src/", import.meta.url));
const constructors = ["SessionTransport", "StartupOrchestrator", "RestoreOrchestrator"];
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
  entry.isDirectory() ? files(path.join(dir, entry.name)) : entry.isFile() && entry.name.endsWith(".ts") ? [path.join(dir, entry.name)] : []);

it("lifecycle startup and transport require SeatHistory, including restore's composed startup", () => {
  const declarations: string[] = [];
  const sites: string[] = [];
  const missing: string[] = [];
  const compositionSites: string[] = [];
  const startupCompositionSites: string[] = [];
  const transportCompositionSites: string[] = [];
  for (const file of files(root)) {
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const relative = path.relative(root, file);
    const visit = (node: ts.Node): void => {
      if (ts.isInterfaceDeclaration(node) && ["SessionTransportDeps", "StartupOrchestratorDeps", "RestoreCompositionDeps"].includes(node.name.text)
        && !(relative === "domain/startup-orchestrator.ts" && node.name.text === "StartupOrchestratorDeps")) {
        const history = node.members.filter((member) => member.name?.getText(source) === "seatHistory");
        const property = history[0];
        declarations.push(node.name.text);
        if (history.length !== 1 || !property || !ts.isPropertySignature(property) || property.questionToken || property.type?.getText(source) !== "SeatHistory") missing.push(`${node.name.text}: required SeatHistory`);
      }
      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && constructors.includes(node.expression.text)) {
        sites.push(`${relative}:${node.expression.text}`);
        const options = node.arguments?.[0];
        const required = node.expression.text === "RestoreOrchestrator" ? "startupLaunch" : node.expression.text === "StartupOrchestrator" ? "sessionTransport" : "seatHistory";
        if (!options || !ts.isObjectLiteralExpression(options) || !options.properties.some((property) => property.name?.getText(source) === required)) missing.push(`${relative}:${node.expression.text}: ${required}`);
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "composeRestoreOrchestrator") {
        compositionSites.push(relative);
        const options = node.arguments[0];
        if (!options || !ts.isObjectLiteralExpression(options) || !options.properties.some((property) => property.name?.getText(source) === "seatHistory")) missing.push(`${relative}:composeRestoreOrchestrator: seatHistory`);
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "composeStartupOrchestrator") {
        startupCompositionSites.push(relative);
        const options = node.arguments[1];
        if (!options || !ts.isObjectLiteralExpression(options) || !options.properties.some((property) => property.name?.getText(source) === "seatHistory")) missing.push(`${relative}:composeStartupOrchestrator: seatHistory`);
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "composeSessionTransport") {
        transportCompositionSites.push(relative);
        const options = node.arguments[1];
        if (!options || !ts.isObjectLiteralExpression(options) || !options.properties.some((property) => property.name?.getText(source) === "seatHistory")) missing.push(`${relative}:composeSessionTransport: seatHistory`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  expect(declarations.sort()).toEqual(["SessionTransportDeps", "StartupOrchestratorDeps", "RestoreCompositionDeps"].sort());
  expect(sites).toHaveLength(3);
  expect(compositionSites).toEqual(["startup.ts"]);
  expect(startupCompositionSites.sort()).toEqual(["adapters/sqlite-restore-composition.ts", "startup.ts"]);
  expect(transportCompositionSites.sort()).toEqual(["adapters/sqlite-lifecycle-a-composition.ts", "startup.ts"]);
  expect(missing).toEqual([]);
});
