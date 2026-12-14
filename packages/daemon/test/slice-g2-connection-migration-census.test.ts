import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const groups = [
  { name: "snapshot capture domain", path: "domain/snapshot-capture.ts" },
  { name: "snapshot capture adapter", path: "adapters/sqlite-snapshot-capture.ts" },
  { name: "session transport domain", path: "domain/session-transport.ts" },
  { name: "startup orchestrator domain", path: "domain/startup-orchestrator.ts" },
];

let cachedProgram: ts.Program | undefined;
function programOfDaemon(): ts.Program {
  if (cachedProgram) return cachedProgram;
  const configPath = fileURLToPath(new URL("../tsconfig.json", import.meta.url));
  const config = ts.readConfigFile(configPath, (path) => ts.sys.readFile(path));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, fileURLToPath(new URL("../", import.meta.url)));
  cachedProgram = ts.createProgram(parsed.fileNames, parsed.options);
  return cachedProgram;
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
          calls.push(`${path}:${source!.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
        }
        for (const arg of node.arguments) {
          const argSymbol = checker.getTypeAtLocation(arg).getSymbol();
          if (argSymbol?.declarations?.some((declaration) =>
            ["/domain/rig-repository.ts", "/domain/rig-repository-records.ts"].some((suffix) => declaration.getSourceFile().fileName.endsWith(suffix)))) {
            calls.push(`${path}:${source!.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    expect(calls).toEqual([]);
  });
});
