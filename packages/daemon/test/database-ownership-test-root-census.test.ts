// ipzz: in-process ownership probes must inject a private lock root. Spawned real-daemon tests deliberately use the production root.
// This census covers direct factory calls, direct daemon claims, imports of the production singleton and the existing daemon-like child
// script shape; an obfuscated alias or dynamically assembled program is outside this accidental-test-regression check. workspaces-lwpv adds
// the lock pruner, which deletes files under its root: the same rule holds for its factory, the daemon's sweep and its singleton.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const repo = new URL("../../..", import.meta.url).pathname;
const thisFile = "packages/daemon/test/database-ownership-test-root-census.test.ts";
function testFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) return testFiles(file);
    return entry.isFile() && /\.tsx?$/.test(entry.name) ? [file] : [];
  });
}
function unsafeClaims(source: string): string[] {
  const file = ts.createSourceFile("test.ts", source, ts.ScriptTarget.Latest, true);
  const findings: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
      if (name === "createDatabaseOwnershipClaim" && (node.arguments.length < 2 || node.arguments[1]?.getText(file) === "databaseOwnershipRoot")) findings.push("factory root");
      if (name === "claimDaemonDatabase" && node.arguments.length < 2) findings.push("daemon singleton");
      if (name === "claimDatabaseWithoutWaiting") findings.push("destroy singleton");
      if ((name === "createLockPruner" || name === "createCooperativeLockPruner") && (node.arguments.length < 2 || node.arguments[1]?.getText(file) === "databaseOwnershipRoot")) findings.push("pruner root");
      if ((name === "sweepOwnershipLocks" || name === "sweepOwnershipLocksCooperatively") && node.arguments.length < 2) findings.push("sweep singleton");
    }
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text.includes("daemon-database-claim")) {
      const named = node.importClause?.namedBindings;
      if (named && ts.isNamedImports(named) && named.elements.some((e) => (e.propertyName ?? e.name).text === "claimDatabaseOwnership")) findings.push("claim singleton import");
      if (named && ts.isNamedImports(named) && named.elements.some((e) => (e.propertyName ?? e.name).text === "pruneUnheldOwnershipLocks")) findings.push("pruner singleton import");
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  // Child scripts are strings to the TypeScript parser. Catch the existing one-argument spelling in them too.
  if (/createDatabaseOwnershipClaim\s*\(\s*\(\s*\)\s*=>\s*Database\s*\)/.test(source)) findings.push("child factory root");
  if (/create(?:Cooperative)?LockPruner\s*\(\s*\(\s*\)\s*=>\s*Database\s*\)/.test(source)) findings.push("child pruner root");
  return findings;
}

describe("ipzz: private roots for in-process ownership claims", () => {
  it("censuses every daemon and CLI test source, with a nonzero claim population", () => {
    const files = [join(repo, "packages/daemon/test"), join(repo, "packages/cli/test")].flatMap(testFiles)
      .filter((file) => relative(repo, file) !== thisFile);
    let population = 0;
    const violations: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      if (["createDatabaseOwnershipClaim", "claimDaemonDatabase", "claimDatabaseWithoutWaiting", "createLockPruner", "createCooperativeLockPruner", "sweepOwnershipLocks", "sweepOwnershipLocksCooperatively"].some((name) => text.includes(name))) population++;
      for (const finding of unsafeClaims(text)) violations.push(`${relative(repo, file)}: ${finding}`);
    }
    console.log(`ipzz test-root census: ${files.length} test sources, ${population} claim-bearing files`);
    expect(files.length).toBeGreaterThan(500);
    expect(population).toBeGreaterThan(2);
    expect(violations).toEqual([]);
  });
  it("finds the singleton and missing-root shapes while accepting an injected root", () => {
    expect(unsafeClaims('createDatabaseOwnershipClaim(() => Database);')).toContain("factory root");
    expect(unsafeClaims('createDatabaseOwnershipClaim(() => Database, databaseOwnershipRoot);')).toContain("factory root");
    expect(unsafeClaims('claimDaemonDatabase(file);')).toContain("daemon singleton");
    expect(unsafeClaims('claimDatabaseWithoutWaiting(file);')).toContain("destroy singleton");
    expect(unsafeClaims('import { claimDatabaseOwnership } from "../src/daemon-database-claim.js";')).toContain("claim singleton import");
    expect(unsafeClaims('createDatabaseOwnershipClaim(() => Database, () => privateRoot);')).toEqual([]);
    expect(unsafeClaims('createLockPruner(() => Database);')).toContain("pruner root");
    expect(unsafeClaims('createLockPruner(() => Database, databaseOwnershipRoot);')).toContain("pruner root");
    expect(unsafeClaims('sweepOwnershipLocks([identity]);')).toContain("sweep singleton");
    expect(unsafeClaims('createCooperativeLockPruner(() => Database);')).toContain("pruner root");
    expect(unsafeClaims('sweepOwnershipLocksCooperatively([identity]);')).toContain("sweep singleton");
    expect(unsafeClaims('import { pruneUnheldOwnershipLocks } from "../src/daemon-database-claim.js";')).toContain("pruner singleton import");
    expect(unsafeClaims('const s = `createLockPruner(() => Database)`;')).toContain("child pruner root");
    expect(unsafeClaims('createLockPruner(() => Database, () => privateRoot); sweepOwnershipLocks([], prune);')).toEqual([]);
  });
});
