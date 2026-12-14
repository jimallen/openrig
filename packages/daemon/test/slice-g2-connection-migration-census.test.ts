import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { loadCachedDaemonProgram } from "./helpers/census-program-cache.js";

const groups = [
  { name: "snapshot capture domain", path: "domain/snapshot-capture.ts" },
  { name: "snapshot capture adapter", path: "adapters/sqlite-snapshot-capture.ts" },
  { name: "session transport domain", path: "domain/session-transport.ts" },
  { name: "startup orchestrator domain", path: "domain/startup-orchestrator.ts" },
];

function programOfDaemon(): ts.Program {
  return loadCachedDaemonProgram("tsconfig.json").program;
}

describe("workspaces-985z slice G2 connection migration", () => {
  it.each(groups)("$name does not ask RigRepository or RigRepositoryRecords for connection identity", ({ path }) => {
    const program = programOfDaemon();
    const checker = program.getTypeChecker();
    const source = program.getSourceFile(fileURLToPath(new URL(`../src/${path}`, import.meta.url)));
    if (!source) throw new Error(`Missing production source: ${path}`);
    const calls: string[] = [];
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
          && ["sharesConnectionWith", "isConnectionSharedBy"].includes(node.expression.name.text)) {
        const symbol = checker.getSymbolAtLocation(node.expression.name);
        if (symbol?.declarations?.some((declaration) =>
          ["/domain/rig-repository.ts", "/domain/rig-repository-records.ts"].some((suffix) => declaration.getSourceFile().fileName.endsWith(suffix)))) {
          calls.push(`${path}:${String(node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1)}`);
        }
        for (const arg of node.arguments) {
          const argSymbol = checker.getTypeAtLocation(arg).getSymbol();
          if (argSymbol?.declarations?.some((declaration) =>
            ["/domain/rig-repository.ts", "/domain/rig-repository-records.ts"].some((suffix) => declaration.getSourceFile().fileName.endsWith(suffix)))) {
            calls.push(`${path}:${String(node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1)}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    expect(calls).toEqual([]);
  });
});
