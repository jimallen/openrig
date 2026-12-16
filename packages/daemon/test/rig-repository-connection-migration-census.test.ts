import { fileURLToPath } from "node:url";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { loadCachedDaemonProgram } from "./helpers/census-program-cache.js";

const DAEMON_ROOT = fileURLToPath(new URL("../", import.meta.url));
const CONNECTION_METHODS = new Set(["sharesConnectionWith", "isConnectionSharedBy"]);
// workspaces-w6b6q: two tests build a whole TypeScript program (tsconfig.json, then tsconfig.test.json) and type-check
// references across it; their wall time scales with host contention, not with the census. Measured for the
// tsconfig.test.json test: 4.9-15.5 s in merge gates G86-G91, 21.8 s in G92 (load 20.6, 6 workers: failed the 20 s
// default), 5.0-6.1 s alone and 10.2 s inside the 255-file census run at load 14-43 (build-arch2, 2026-12-16). The
// tsconfig.json test: 1.6 s alone, 4.9 s in the census run. The population is unchanged; only the time allowed is.
// 120 s matches the other whole-program census (hc-unchecked-connections-census).
const WHOLE_PROGRAM_TIMEOUT_MS = 120_000;

function loadProgram(tsconfigName: "tsconfig.json" | "tsconfig.test.json"): ts.Program {
  return loadCachedDaemonProgram(tsconfigName).program;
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
          calls.push(`${node.expression.name.text}:${String(node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1)}`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    expect(calls).toEqual([]);
  }, WHOLE_PROGRAM_TIMEOUT_MS);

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
            hits.push(`${rel}:${String(line)}:${node.name.text}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
    expect(hits).toEqual([]);
  }, WHOLE_PROGRAM_TIMEOUT_MS);
});
