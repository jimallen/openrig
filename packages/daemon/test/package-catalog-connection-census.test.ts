import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqlitePackageRepository } from "../src/adapters/sqlite-package-repository.js";
import { bindSqliteConnection } from "../src/adapters/sqlite-connection-identity.js";
import { composePackageInstallService, SqliteInstallRepository as InstallRepository } from "../src/adapters/sqlite-install-repository.js";
import { InstallEngine } from "../src/domain/install-engine.js";
import { InstallVerifier } from "../src/domain/install-verifier.js";
import type { PackageRepository } from "../src/domain/bundle/package-repository.js";
import { PackageInstallService } from "../src/domain/bundle/package-install-service.js";

const SRC_ROOT = resolve(import.meta.dirname, "../src");

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out.sort();
}

function inspectPackageInstall(filePath: string): { identifiers: Set<string>; newCount: number } {
  const sf = ts.createSourceFile(filePath, readFileSync(filePath, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const identifiers: Set<string> = new Set();
  let newCount = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) identifiers.add(node.text);
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "PackageInstallService") newCount += 1;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { identifiers, newCount };
}

it("retains the package install service's same-connection refusal at composePackageInstallService", () => {
  const one = createDb();
  const two = createDb();
  try {
    const installRepo = new InstallRepository(one);
    const packageRepo = new SqlitePackageRepository(two);
    const installEngine = new InstallEngine(installRepo, { readFile: () => "", writeFile: () => { return; }, exists: () => false, mkdirp: () => { return; }, copyFile: () => { return; }, deleteFile: () => { return; } });
    const installVerifier = new InstallVerifier(installRepo, packageRepo, { readFile: () => "", exists: () => false });
    expect(() => composePackageInstallService({ packageRepo, installRepo, installEngine, installVerifier }))
      .toThrow("PackageInstallService: installRepo must share the same db handle");
    const same = new SqlitePackageRepository(one);
    const port: PackageRepository = {
      createPackage: (input) => same.createPackage(input),
      getPackage: (id) => same.getPackage(id),
      findByNameVersion: (name, version) => same.findByNameVersion(name, version),
      listPackages: () => same.listPackages(),
      listPackageSummaries: () => same.listPackageSummaries(),
    };
    bindSqliteConnection(port, one);
    const composed = composePackageInstallService({ packageRepo: port, installRepo, installEngine, installVerifier });
    expect(composed).toBeInstanceOf(PackageInstallService);
    expect(composed.sharesConnectionWith(one)).toBe(true);
    expect(composed.sharesConnectionWith(two)).toBe(false);
  } finally { one.close(); two.close(); }
});

it("S16/9.61 AST census & pure domain construction: PackageInstallService holds zero connection-sharing checks or methods and src/ constructs it only in adapters/sqlite-install-repository.ts", () => {
  const one = createDb();
  const two = createDb();
  try {
    const installRepo = new InstallRepository(one);
    const packageRepo = new SqlitePackageRepository(two);
    const installEngine = new InstallEngine(installRepo, { readFile: () => "", writeFile: () => { return; }, exists: () => false, mkdirp: () => { return; }, copyFile: () => { return; }, deleteFile: () => { return; } });
    const installVerifier = new InstallVerifier(installRepo, packageRepo, { readFile: () => "", exists: () => false });
    // Domain constructor itself is pure and does not check SQLite handle identity (adapter composer owns the guard).
    expect(() => new PackageInstallService({ packageRepo, installRepo, installEngine, installVerifier })).not.toThrow();
  } finally { one.close(); two.close(); }

  expect("sharesConnectionWith" in PackageInstallService.prototype).toBe(false);

  const domainSrc = inspectPackageInstall(join(SRC_ROOT, "domain/bundle/package-install-service.ts"));
  expect(domainSrc.identifiers.has("isConnectionSharedBy")).toBe(false);
  expect(domainSrc.identifiers.has("sharesConnectionWith")).toBe(false);

  const callers = walkTsFiles(SRC_ROOT)
    .filter((file) => inspectPackageInstall(file).newCount > 0)
    .map((file) => relative(SRC_ROOT, file).split("\\").join("/"));
  expect(callers).toEqual(["adapters/sqlite-install-repository.ts"]);
});
