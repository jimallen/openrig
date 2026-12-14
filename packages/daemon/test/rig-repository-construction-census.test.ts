import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { fingerprintFiles, loadCachedTsProgram, walkTsFiles } from "./helpers/census-program-cache.js";
import { censusTimeout } from "./helpers/wait-timeout.js";
// workspaces-8or4: this census costs 55.3 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(55_300) });

const sourceRoot = fileURLToPath(new URL("../src/", import.meta.url));
const defaultConfigPath = fileURLToPath(new URL("../tsconfig.json", import.meta.url));

function constructionSites(
  className: string,
  declarationSuffix: string,
  target: { rootDir: string; configPath: string } = { rootDir: sourceRoot, configPath: defaultConfigPath },
): { population: number; paths: string[] } {
  const files = walkTsFiles(target.rootDir);
  const { program, checker } = loadCachedTsProgram(target.configPath, files);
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
          paths.push(relative(target.rootDir, path).split("\\").join("/"));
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
    console.log(`rig repository construction census: ${String(result.population)} source files, ${String(result.paths.length)} constructions`);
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

  it("workspaces-9bd48 F1 pin: invalidates the cached program when a file is added, edited in place, or removed", () => {
    const tmpDir = mkdtempSync(join(os.tmpdir(), "rig-repo-census-cache-"));
    try {
      const tmpSrc = join(tmpDir, "src");
      mkdirSync(join(tmpSrc, "domain"), { recursive: true });
      const tmpConfig = join(tmpDir, "tsconfig.json");
      writeFileSync(tmpConfig, JSON.stringify({
        compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true },
        include: ["src/**/*.ts"],
      }));
      writeFileSync(join(tmpSrc, "domain", "rig-repository.ts"), "export class RigRepository {}\n");
      const target = { rootDir: tmpSrc, configPath: tmpConfig };

      // 1. Warm the cache on the initial source tree.
      const before = constructionSites("RigRepository", "/domain/rig-repository.ts", target);
      expect(before).toEqual({ population: 1, paths: [] });

      // 2. Add a new source file that constructs RigRepository -> cache MUST invalidate and find it.
      const probePath = join(tmpSrc, "probe-constructor.ts");
      writeFileSync(
        probePath,
        'import { RigRepository } from "./domain/rig-repository.js";\nexport const r = new RigRepository();\n',
      );
      const afterAdd = constructionSites("RigRepository", "/domain/rig-repository.ts", target);
      expect(afterAdd).toEqual({ population: 2, paths: ["probe-constructor.ts"] });

      // 3. Edit that file in place (same millisecond) to remove construction -> cache MUST see new content.
      writeFileSync(
        probePath,
        'import type { RigRepository } from "./domain/rig-repository.js";\nexport type R = RigRepository;\n',
      );
      const afterEdit = constructionSites("RigRepository", "/domain/rig-repository.ts", target);
      expect(afterEdit).toEqual({ population: 2, paths: [] });

      // 4. Remove the added file -> population drops back to 1.
      rmSync(probePath, { force: true });
      const afterRemove = constructionSites("RigRepository", "/domain/rig-repository.ts", target);
      expect(afterRemove).toEqual({ population: 1, paths: [] });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("workspaces-9bd48 R2-1 pin: invalidates the cached program when an extended parent tsconfig changes", () => {
    const tmpDir = mkdtempSync(join(os.tmpdir(), "rig-repo-census-extends-"));
    try {
      const tmpSrc = join(tmpDir, "src");
      mkdirSync(join(tmpSrc, "domain"), { recursive: true });
      mkdirSync(join(tmpSrc, "alt"), { recursive: true });
      const baseConfig = join(tmpDir, "tsconfig.base.json");
      const childConfig = join(tmpDir, "tsconfig.json");

      writeFileSync(baseConfig, JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          baseUrl: ".",
          paths: { "@probe/*": ["./src/alt/*"] },
        },
      }));
      writeFileSync(childConfig, JSON.stringify({
        extends: "./tsconfig.base.json",
        include: ["src/**/*.ts"],
      }));
      writeFileSync(join(tmpSrc, "domain", "rig-repository.ts"), "export class RigRepository {}\n");
      writeFileSync(join(tmpSrc, "alt", "rig-repository.ts"), "export class RigRepository {}\n");
      writeFileSync(
        join(tmpSrc, "caller.ts"),
        'import { RigRepository } from "@probe/rig-repository.js";\nexport const r = new RigRepository();\n',
      );
      const target = { rootDir: tmpSrc, configPath: childConfig };

      // 1. Warm the cache while tsconfig.base.json maps @probe/* -> src/alt/* (NOT /domain/rig-repository.ts).
      const before = constructionSites("RigRepository", "/domain/rig-repository.ts", target);
      expect(before).toEqual({ population: 3, paths: [] });

      // 2. Edit ONLY the extended parent tsconfig.base.json (child tsconfig.json and all .ts files untouched)
      //    so @probe/* now resolves to src/domain/*. Cache MUST invalidate and find caller.ts.
      writeFileSync(baseConfig, JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          baseUrl: ".",
          paths: { "@probe/*": ["./src/domain/*"] },
        },
      }));
      const afterBaseEdit = constructionSites("RigRepository", "/domain/rig-repository.ts", target);
      expect(afterBaseEdit).toEqual({ population: 3, paths: ["caller.ts"] });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("workspaces-9bd48 R2-2 pin: length-prefixed fingerprint prevents path/NUL/content framing collisions", () => {
    const tmpDir = mkdtempSync(join(os.tmpdir(), "rig-repo-census-frame-"));
    try {
      const fileA = join(tmpDir, "a.ts");
      const fileB = join(tmpDir, "b.ts");
      writeFileSync(fileA, "// first");
      writeFileSync(fileB, "// second");
      const twoFilesDigest = fingerprintFiles([fileA, fileB]);

      // Replace a.ts with embedded NUL + path of b.ts + NUL + content of b.ts, and remove b.ts.
      // Under delimiter framing (`path\0content\0`), these two populations produced the exact same hash.
      writeFileSync(fileA, `// first\0${fileB}\0// second`);
      rmSync(fileB, { force: true });
      const oneFileDigest = fingerprintFiles([fileA]);

      expect(oneFileDigest).not.toBe(twoFilesDigest);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
