import { fileURLToPath } from "node:url";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const DAEMON_ROOT = fileURLToPath(new URL("../", import.meta.url));
const CONNECTION_METHODS = new Set(["sharesConnectionWith", "isConnectionSharedBy"]);

const programCache: Map<string, ts.Program> = new Map();
function loadProgram(tsconfigName: "tsconfig.json" | "tsconfig.test.json"): ts.Program {
  const existing = programCache.get(tsconfigName);
  if (existing) return existing;
  const configPath = path.join(DAEMON_ROOT, tsconfigName);
  const config = ts.readConfigFile(configPath, (p) => ts.sys.readFile(p));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, DAEMON_ROOT);
  const oldProgram = tsconfigName === "tsconfig.test.json" ? programCache.get("tsconfig.json") : undefined;
  const program = ts.createProgram(parsed.fileNames, parsed.options, undefined, oldProgram);
  programCache.set(tsconfigName, program);
  return program;
}

function declaredConnectionMethods(program: ts.Program, relFile: string, typeName: string): string[] {
  const sf = program.getSourceFile(path.join(DAEMON_ROOT, relFile));
  if (!sf) throw new Error(`${relFile} is missing from the daemon program`);
  const found: string[] = [];
  function visit(node: ts.Node): void {
    if ((ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node)) && node.name?.text === typeName) {
      for (const member of node.members) {
        if ((ts.isMethodDeclaration(member) || ts.isMethodSignature(member)) && member.name && ts.isIdentifier(member.name)
            && CONNECTION_METHODS.has(member.name.text)) {
          found.push(member.name.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return found.sort();
}

describe("rig repository connection migration", () => {
  it("createApp does not ask the domain repository for connection identity", () => {
    const program = loadProgram("tsconfig.json");
    const sourcePath = path.join(DAEMON_ROOT, "src/server.ts");
    const source = program.getSourceFile(sourcePath);
    expect(source).toBeDefined();
    if (!source) throw new Error("server.ts is missing from the daemon program");
    const checker = program.getTypeChecker();
    const calls: string[] = [];
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
          && CONNECTION_METHODS.has(node.expression.name.text)) {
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

  it("workspaces-985z Slice H: RigRepository and RigRepositoryRecords declare zero connection-identity methods while SqliteRigRepositoryRecords keeps both", () => {
    const program = loadProgram("tsconfig.json");
    expect(declaredConnectionMethods(program, "src/domain/rig-repository.ts", "RigRepository")).toEqual([]);
    expect(declaredConnectionMethods(program, "src/domain/rig-repository-records.ts", "RigRepositoryRecords")).toEqual([]);
    expect(declaredConnectionMethods(program, "src/adapters/sqlite-rig-repository-records.ts", "SqliteRigRepositoryRecords")).toEqual([
      "isConnectionSharedBy",
      "sharesConnectionWith",
    ]);
  });

  it("workspaces-985z Slice H: zero resolved references to RigRepository or RigRepositoryRecords connection methods exist across daemon src and tests", () => {
    const program = loadProgram("tsconfig.test.json");
    const checker = program.getTypeChecker();
    const targets = new Set([
      path.join(DAEMON_ROOT, "src/domain/rig-repository.ts"),
      path.join(DAEMON_ROOT, "src/domain/rig-repository-records.ts"),
    ]);
    const hits: string[] = [];
    for (const sf of program.getSourceFiles()) {
      if (sf.isDeclarationFile || !sf.fileName.startsWith(DAEMON_ROOT)) continue;
      if (!sf.text.includes("sharesConnectionWith") && !sf.text.includes("isConnectionSharedBy") && !sf.text.includes("\\u")) continue;
      const rel = path.relative(DAEMON_ROOT, sf.fileName).split("\\").join("/");
      const visit = (node: ts.Node): void => {
        if (ts.isPropertyAccessExpression(node) && CONNECTION_METHODS.has(node.name.text)) {
          const sym = checker.getSymbolAtLocation(node.name);
          if (sym?.declarations?.some((d) => targets.has(d.getSourceFile().fileName))) {
            const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
            hits.push(`${rel}:${line}:${node.name.text}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
    expect(hits).toEqual([]);
  });
});
