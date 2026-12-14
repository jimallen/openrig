import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const groups = [
  { name: "seat status and switch", paths: ["domain/seat-status-service.ts", "domain/seat-switch-client-service.ts"] },
  { name: "seat handover", paths: ["domain/seat-handover-planner.ts", "domain/seat-handover-service.ts", "adapters/sqlite-seat-handover-persistence.ts", "adapters/sqlite-seat-lifecycle-ports.ts"] },
];

let cachedProgram: { program: ts.Program; checker: ts.TypeChecker } | undefined;
function daemonProgram(): { program: ts.Program; checker: ts.TypeChecker } {
  if (cachedProgram) return cachedProgram;
  const configPath = fileURLToPath(new URL("../tsconfig.json", import.meta.url));
  const config = ts.readConfigFile(configPath, (path) => ts.sys.readFile(path));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, fileURLToPath(new URL("../", import.meta.url)));
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  cachedProgram = { program, checker: program.getTypeChecker() };
  return cachedProgram;
}

describe("seat connection migration", () => {
  it.each(groups)("$name does not ask the domain rig repository for connection identity", ({ paths }) => {
    const { program, checker } = daemonProgram();
    const calls: string[] = [];
    for (const relativePath of paths) {
      const path = fileURLToPath(new URL(`../src/${relativePath}`, import.meta.url));
      const source = program.getSourceFile(path);
      if (!source) throw new Error(`Missing production source: ${path}`);
      function visit(node: ts.Node): void {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
            && ["sharesConnectionWith", "isConnectionSharedBy"].includes(node.expression.name.text)) {
          const symbol = checker.getSymbolAtLocation(node.expression.name);
          if (symbol?.declarations?.some((declaration) => declaration.getSourceFile().fileName.endsWith("/domain/rig-repository.ts"))) {
            calls.push(`${relativePath}:${source!.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(source);
    }
    expect(calls).toEqual([]);
  });
});
