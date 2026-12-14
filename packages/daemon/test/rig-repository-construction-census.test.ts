import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { censusTimeout } from "./helpers/wait-timeout.js";
// workspaces-8or4: this census costs 55.3 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(55_300) });

const sourceRoot = fileURLToPath(new URL("../src/", import.meta.url));
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sources(path) : path.endsWith(".ts") ? [path] : [];
  });
}

let cachedProgram: { files: string[]; program: ts.Program; checker: ts.TypeChecker } | undefined;
function daemonProgram(): { files: string[]; program: ts.Program; checker: ts.TypeChecker } {
  if (cachedProgram) return cachedProgram;
  const files = sources(sourceRoot);
  const configPath = fileURLToPath(new URL("../tsconfig.json", import.meta.url));
  const config = ts.readConfigFile(configPath, (path) => ts.sys.readFile(path));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, fileURLToPath(new URL("../", import.meta.url)));
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  cachedProgram = { files, program, checker: program.getTypeChecker() };
  return cachedProgram;
}

function constructionSites(className: string, declarationSuffix: string): { population: number; paths: string[] } {
  const { files, program, checker } = daemonProgram();
  const paths: string[] = [];
  for (const path of files) {
    const source = program.getSourceFile(path);
    if (!source) throw new Error(`Production source missing from daemon program: ${path}`);
    function visit(node: ts.Node): void {
      if (ts.isNewExpression(node)) {
        let symbol = checker.getSymbolAtLocation(node.expression);
        if (symbol && (symbol.flags & ts.SymbolFlags.Alias) !== 0) symbol = checker.getAliasedSymbol(symbol);
        const candidates = [symbol, checker.getTypeAtLocation(node.expression).getSymbol()];
        if (candidates.some((candidate) => candidate?.declarations?.some((declaration) => ts.isClassDeclaration(declaration)
          && declaration.name?.text === className && declaration.getSourceFile().fileName.endsWith(declarationSuffix)))) {
          paths.push(relative(sourceRoot, path).split("\\").join("/"));
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return { population: files.length, paths: paths.sort() };
}

describe("rig repository construction census", () => {
  it("reads the production source population and names every repository construction", () => {
    const result = constructionSites("RigRepository", "/domain/rig-repository.ts");
    console.log(`rig repository construction census: ${result.population} source files, ${result.paths.length} constructions`);
    expect(result.population).toBeGreaterThanOrEqual(1333);
    expect(result.paths).toEqual([
      "adapters/compose-rig-repository.ts",
      "adapters/sqlite-bundle-install-facts.ts",
      "adapters/sqlite-seat-writer.ts",
      "seed.ts",
    ]);
  });

  it.each([
    ["SeatStatusService", "/domain/seat-status-service.ts"],
    ["SeatSwitchClientService", "/domain/seat-switch-client-service.ts"],
    ["SeatHandoverPlanner", "/domain/seat-handover-planner.ts"],
    ["SeatHandoverService", "/domain/seat-handover-service.ts"],
  ])("constructs %s only in the seat composition", (name, declaration) => {
    const result = constructionSites(name, declaration);
    expect(result.population).toBeGreaterThanOrEqual(1334);
    expect(result.paths).toEqual(["adapters/sqlite-seat-services-composition.ts"]);
  });

  it.each([
    ["RigSpecExporter", "/domain/rigspec-exporter.ts"],
    ["RigSpecPreflight", "/domain/rigspec-preflight.ts"],
  ])("constructs %s only in the rig spec composition", (name, declaration) => {
    const result = constructionSites(name, declaration);
    expect(result.population).toBeGreaterThanOrEqual(1335);
    expect(result.paths).toEqual(["adapters/sqlite-rigspec-composition.ts"]);
  });

  it("constructs RigSpecSourceService only in the rig source composition", () => {
    const result = constructionSites("RigSpecSourceService", "/domain/rig-spec-source-service.ts");
    expect(result.population).toBeGreaterThanOrEqual(1336);
    expect(result.paths).toEqual(["adapters/sqlite-rig-source-composition.ts"]);
  });

  it.each([
    ["NodeLauncher", "/domain/node-launcher.ts", "adapters/sqlite-lifecycle-a-composition.ts"],
    ["StartupOrchestrator", "/domain/startup-orchestrator.ts", "adapters/sqlite-lifecycle-a-composition.ts"],
    ["BootstrapOrchestrator", "/domain/bootstrap-orchestrator.ts", "adapters/sqlite-running-name-composition.ts"],
  ])("constructs %s only in its lifecycle edge composition", (name, declaration, composer) => {
    const result = constructionSites(name, declaration);
    expect(result.population).toBeGreaterThanOrEqual(1353);
    expect(result.paths).toEqual([composer]);
  });

  it.each([
    ["RigEdgeService", "/domain/rig-edge-service.ts"],
    ["RigLifecycleService", "/domain/rig-lifecycle-service.ts"],
    ["RigTeardownOrchestrator", "/domain/rig-teardown.ts"],
  ])("constructs %s only in its lifecycle B edge composition", (name, declaration) => {
    const result = constructionSites(name, declaration);
    expect(result.population).toBeGreaterThanOrEqual(1354);
    expect(result.paths).toEqual(["adapters/sqlite-lifecycle-b-composition.ts"]);
  });

  it.each([
    ["SessionReconciler", "/domain/session-reconciler.ts", ["adapters/sqlite-session-reconciler-composition.ts"]],
    ["RestoreOrchestrator", "/domain/restore-orchestrator.ts", ["adapters/sqlite-restore-composition.ts"]],
    ["PodRigInstantiator", "/domain/rigspec-instantiator.ts", ["adapters/sqlite-running-name-composition.ts"]],
    ["SqliteRigMaterializationStore", "/adapters/sqlite-rig-materialization-store.ts", [
      "adapters/sqlite-running-name-composition.ts",
      "adapters/sqlite-running-name-composition.ts",
    ]],
  ])("constructs %s only in its slice G1 edge composition", (name, declaration, expectedPaths) => {
    const result = constructionSites(name, declaration);
    expect(result.population).toBeGreaterThanOrEqual(1354);
    expect(result.paths).toEqual(expectedPaths);
  });

  it("constructs SessionTransport only in its slice G2 edge composition", () => {
    const result = constructionSites("SessionTransport", "/domain/session-transport.ts");
    expect(result.population).toBeGreaterThanOrEqual(1354);
    expect(result.paths).toEqual(["adapters/sqlite-session-transport-composition.ts"]);
  });

  it("never constructs SnapshotCapture directly in src (only via SqliteSnapshotCapture)", () => {
    const direct = constructionSites("SnapshotCapture", "/domain/snapshot-capture.ts");
    expect(direct.population).toBeGreaterThanOrEqual(1354);
    expect(direct.paths).toEqual([]);
    const sqlite = constructionSites("SqliteSnapshotCapture", "/adapters/sqlite-snapshot-capture.ts");
    expect(sqlite.paths).toEqual([]);
    const rehydrate = constructionSites("SqliteSeatRehydrateCapture", "/adapters/sqlite-seat-rehydrate-capture.ts");
    expect(rehydrate.paths).toEqual(["startup.ts"]);
  });

  it("finds the composition and the existing SQLite records constructors", () => {
    const result = constructionSites("SqliteRigRepositoryRecords", "/adapters/sqlite-rig-repository-records.ts");
    expect(result.paths).toEqual([
      "adapters/compose-rig-repository.ts",
      "adapters/sqlite-bundle-install-facts.ts",
      "adapters/sqlite-rig-repository-records.ts",
      "adapters/sqlite-rig-repository-records.ts",
      "adapters/sqlite-seat-writer.ts",
      "seed.ts",
    ]);
  });
});
