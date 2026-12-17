import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { loadCachedDaemonProgram } from "./helpers/census-program-cache.js";
import { must } from "./helpers/must.js";

const groups = [
  { name: "rig edge", path: "domain/rig-edge-service.ts" },
  { name: "rig lifecycle", path: "domain/rig-lifecycle-service.ts" },
  { name: "rig teardown", path: "domain/rig-teardown.ts" },
];

function programOfDaemon(): ts.Program {
  return loadCachedDaemonProgram("tsconfig.json").program;
}

describe("lifecycle B connection migration", () => {
  it.each(groups)("$name does not ask a domain rig port or repository for connection identity", ({ path }) => {
    const program = programOfDaemon();
    const checker = program.getTypeChecker();
    const source = program.getSourceFile(fileURLToPath(new URL(`../src/${path}`, import.meta.url)));
    if (!source) throw new Error(`Missing production source: ${path}`);
    const calls: string[] = [];
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
          && ["sharesConnectionWith", "isConnectionSharedBy"].includes(node.expression.name.text)) {
        const symbol = checker.getSymbolAtLocation(node.expression.name);
        if (symbol?.declarations?.some((declaration) => ["/domain/rig-records.ts", "/domain/rig-repository.ts"].some((suffix) => declaration.getSourceFile().fileName.endsWith(suffix)))) {
          calls.push(`${path}:${String(node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1)}`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    expect(calls).toEqual([]);
  });

  it("the rig records port exposes no connection identity question", () => {
    const source = programOfDaemon().getSourceFile(fileURLToPath(new URL("../src/domain/rig-records.ts", import.meta.url)));
    if (!source) throw new Error("Missing rig records port");
    const ports = source.statements.filter((statement): statement is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(statement) && statement.name.text === "RigRecords");
    expect(ports).toHaveLength(1);
    expect(must(ports[0]).members.map((member) => member.name?.getText(source))).not.toContain("sharesConnectionWith");
  });
});
