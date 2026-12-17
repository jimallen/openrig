import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { loadCachedDaemonProgram } from "./helpers/census-program-cache.js";
import { must } from "./helpers/must.js";

const groups = [
  { name: "rig spec source", paths: ["domain/rig-spec-source-service.ts"] },
  { name: "sqlite rig records", paths: ["adapters/sqlite-rig-records.ts"] },
];

function daemonProgram(): { program: ts.Program; checker: ts.TypeChecker } {
  return loadCachedDaemonProgram("tsconfig.json");
}

describe("rig source connection migration", () => {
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
            calls.push(`${relativePath}:${String(node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1)}`);
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(source);
    }
    expect(calls).toEqual([]);
  });
});


describe("rig records domain connection identity", () => {
  it("exposes no connection identity question on the RigRecords port", () => {
    const path = fileURLToPath(new URL("../src/domain/rig-records.ts", import.meta.url));
    const source = ts.createSourceFile(path, must(ts.sys.readFile(path)), ts.ScriptTarget.Latest, true);
    const record = source.statements.find((s): s is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(s) && s.name.text === "RigRecords");
    expect(record, "positive control: the port exists").toBeDefined();
    const methods = must(record).members.filter(ts.isMethodSignature).map((m) => m.name.getText(source));
    expect(methods.filter((m) => m === "sharesConnectionWith" || m === "servesRepository")).toEqual([]);
  });
});

it("the spec source route receives the composed service from app context", () => {
  const route = must(ts.sys.readFile(fileURLToPath(new URL("../src/routes/rig-spec-source.ts", import.meta.url))));
  const server = must(ts.sys.readFile(fileURLToPath(new URL("../src/server.ts", import.meta.url))));
  expect(route).not.toContain("composeRigSpecSourceService(");
  expect(route).toContain('c.get("rigSpecSourceService"');
  expect(server).toContain('c.set("rigSpecSourceService"');
});
