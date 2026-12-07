// P8 — startup ALL_MIGRATIONS mirror-law (0.5.2 release gate). The daemon startup
// path must apply the CANONICAL migration list (db/all-migrations.ts ALL_MIGRATIONS),
// never an inline COPY or alternate list that can silently drift out of sync (a drifted
// startup list = a daemon that boots against a schema the code doesn't expect).
// Production imports the single source; this AST pin makes re-introducing a copy or
// alternate array fail loudly while permitting an optional options argument to migrate().
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve, dirname } from "node:path";
import ts from "typescript";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const STARTUP_SRC = readFileSync(resolve(HERE, "..", "src", "startup.ts"), "utf8");

interface StartupMigrationsAudit {
  canonicalImport: boolean;
  shadowed: boolean;
  migrateCallCount: number;
  invalidCalls: string[];
}

function isMigrateCallee(expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr) && expr.text === "migrate") return true;
  if (ts.isPropertyAccessExpression(expr) && expr.name.text === "migrate") return true;
  return false;
}

function auditStartupMigrations(source: string): StartupMigrationsAudit {
  const sf = ts.createSourceFile("startup.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let canonicalImport = false;
  let shadowed = false;
  let migrateCallCount = 0;
  const invalidCalls: string[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text;
      if (spec.endsWith("/db/all-migrations.js") || spec === "./db/all-migrations.js") {
        const bindings = node.importClause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            const exportedName = el.propertyName ? el.propertyName.text : el.name.text;
            if (exportedName === "ALL_MIGRATIONS" && el.name.text === "ALL_MIGRATIONS") {
              canonicalImport = true;
            }
          }
        }
      }
    }

    if (
      (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isFunctionDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name) &&
      node.name.text === "ALL_MIGRATIONS"
    ) {
      shadowed = true;
    }

    if (ts.isCallExpression(node) && isMigrateCallee(node.expression)) {
      migrateCallCount += 1;
      const secondArg = node.arguments[1];
      if (!secondArg || !ts.isIdentifier(secondArg) || secondArg.text !== "ALL_MIGRATIONS") {
        invalidCalls.push(node.getText(sf));
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return { canonicalImport, shadowed, migrateCallCount, invalidCalls };
}

describe("P8 — startup migrations mirror the canonical ALL_MIGRATIONS", () => {
  it("startup applies the imported ALL_MIGRATIONS, not an inline copy or alternate list", () => {
    const audit = auditStartupMigrations(STARTUP_SRC);
    expect(audit.canonicalImport).toBe(true);
    expect(audit.shadowed).toBe(false);
    expect(audit.migrateCallCount).toBeGreaterThanOrEqual(1);
    expect(audit.invalidCalls).toEqual([]);
  });

  it("the canonical list is imported from the single source and is non-trivial", () => {
    expect(STARTUP_SRC).toMatch(/import\s*\{\s*ALL_MIGRATIONS\s*\}\s*from\s*["'][^"']*db\/all-migrations\.js["']/);
    expect(ALL_MIGRATIONS.length).toBeGreaterThan(50);
  });

  it("non-vacuity: rejects inline copies, spread copies, alternate identifiers, and comment spoofs, while accepting optional options arg", () => {
    const header = `import { ALL_MIGRATIONS } from "./db/all-migrations.js";\n`;
    expect(auditStartupMigrations(`${header}migrate(db, ALL_MIGRATIONS);`)).toEqual({
      canonicalImport: true, shadowed: false, migrateCallCount: 1, invalidCalls: [],
    });
    expect(auditStartupMigrations(`${header}migrate(db, ALL_MIGRATIONS, { onApplied: () => {} });`)).toEqual({
      canonicalImport: true, shadowed: false, migrateCallCount: 1, invalidCalls: [],
    });

    const inlineCopy = auditStartupMigrations(`${header}migrate(db, [{ name: "001" }]);`);
    expect(inlineCopy.invalidCalls).toHaveLength(1);

    const spreadCopy = auditStartupMigrations(`${header}migrate(db, [...ALL_MIGRATIONS], { onApplied: () => {} });`);
    expect(spreadCopy.invalidCalls).toHaveLength(1);

    const otherArray = auditStartupMigrations(`${header}migrate(db, OTHER_MIGRATIONS, { onApplied: () => {} });`);
    expect(otherArray.invalidCalls).toHaveLength(1);

    const commentSpoof = auditStartupMigrations(`${header}// migrate(db, ALL_MIGRATIONS)\nmigrate(db, OTHER);`);
    expect(commentSpoof.invalidCalls).toHaveLength(1);

    const shadowedLocal = auditStartupMigrations(`${header}const ALL_MIGRATIONS = []; migrate(db, ALL_MIGRATIONS);`);
    expect(shadowedLocal.shadowed).toBe(true);
  });
});
