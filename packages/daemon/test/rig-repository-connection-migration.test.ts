import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

describe("rig repository connection migration", () => {
  it("createApp does not ask the domain repository for connection identity", () => {
    const configPath = fileURLToPath(new URL("../tsconfig.json", import.meta.url));
    const config = ts.readConfigFile(configPath, (path) => ts.sys.readFile(path));
    const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, fileURLToPath(new URL("../", import.meta.url)));
    const program = ts.createProgram(parsed.fileNames, parsed.options);
    const path = fileURLToPath(new URL("../src/server.ts", import.meta.url));
    const source = program.getSourceFile(path);
    expect(source).toBeDefined();
    if (!source) throw new Error("server.ts is missing from the daemon program");
    const checker = program.getTypeChecker();
    const calls: string[] = [];
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
          && ["sharesConnectionWith", "isConnectionSharedBy"].includes(node.expression.name.text)) {
        const symbol = checker.getSymbolAtLocation(node.expression.name);
        if (symbol?.declarations?.some((declaration) => declaration.getSourceFile().fileName.endsWith("/domain/rig-repository.ts"))) {
          calls.push(`${node.expression.name.text}:${source!.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    expect(calls).toEqual([]);
  });
});
