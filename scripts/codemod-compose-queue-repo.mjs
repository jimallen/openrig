#!/usr/bin/env node
// Deterministic TypeScript AST codemod for workspaces-pocg.9 U11 Slice 2 (Commit 2).
// Migrates direct SQLite test callers of `new QueueRepository(eventBus, sqliteQueuePorts(db), opts?)`
// and `new QueueRepository(eventBus, ports, opts?)` to `composeQueueRepository` /
// `composeQueueRepositoryFromPorts` from `adapters/sqlite-queue-ports.js`.
//
// Usage:
//   node scripts/codemod-compose-queue-repo.mjs [--check]
//
// Re-run on any new base after rebasing Commit 1 to regenerate Commit 2 without hand-resolving conflicts.

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const CHECK_ONLY = process.argv.includes("--check");

const TEST_ROOTS = [
  path.join(ROOT, "packages/daemon/test"),
  path.join(ROOT, "packages/cli/test"),
  path.join(ROOT, "packages/tui/test"),
];

/** Files that deliberately exercise `new QueueRepository(inMemoryJournal, inMemoryPorts)` directly. */
const SKIP_FILES = new Set([
  "packages/daemon/test/queue-outbox-u11-contract-census.test.ts",
]);

/** @typedef {{ start: number, end: number, replacement: string }} Replacement */

/**
 * @param {string} dir
 * @returns {string[]}
 */
function collectTsFiles(dir) {
  /** @type {string[]} */
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx") || entry.name.endsWith(".mts"))) out.push(full);
  }
  return out.sort();
}

/** The element of a one-element list; undefined for an empty or longer list.
 * @template T
 * @param {readonly T[]} list */
const only = (list) => (list.length === 1 ? list[0] : undefined);

/**
 * @param {ts.Node} node
 * @param {string} name
 * @returns {node is ts.CallExpression}
 */
function isCallTo(node, name) {
  return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name;
}

/** Find `<dbExpr>` inside `sqliteQueuePorts(<dbExpr>)` anywhere within `expr`.
 * @param {ts.Expression} expr
 * @param {ts.SourceFile} source
 * @returns {string | null} */
function findSqliteQueuePortsDbArg(expr, source) {
  /** @type {string | null} */
  let found = null;
  /** @param {ts.Node} node */
  const visit = (node) => {
    if (found) return;
    const dbArg = isCallTo(node, "sqliteQueuePorts") ? only(node.arguments) : undefined;
    if (dbArg) {
      found = dbArg.getText(source);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(expr);
  return found;
}

/** Find `<dbExpr>` inside `new SqliteRigEventLog(<dbExpr>)` within `expr`.
 * @param {ts.Expression} expr
 * @param {ts.SourceFile} source
 * @returns {string | null} */
function findEventLogDbArg(expr, source) {
  /** @type {string | null} */
  let found = null;
  /** @param {ts.Node} node */
  const visit = (node) => {
    if (found) return;
    const dbArg = ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "SqliteRigEventLog"
      ? only(node.arguments ?? [])
      : undefined;
    if (dbArg) {
      found = dbArg.getText(source);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(expr);
  return found;
}

/**
 * Resolve the SQLite database expression backing `portsIdent` by walking enclosing blocks
 * for the nearest prior `const <portsIdent> = ...sqliteQueuePorts(<db>)...` declaration.
 *
 * @param {ts.NewExpression} callNode
 * @param {string} portsIdent
 * @param {ts.Expression} busArg
 * @param {ts.SourceFile} source
 * @returns {string | null}
 */
function resolvePortsDbExpr(callNode, portsIdent, busArg, source) {
  const fromBus = findEventLogDbArg(busArg, source);
  if (fromBus) return fromBus;

  let cursor = callNode.parent;
  while (cursor) {
    if (ts.isBlock(cursor) || ts.isSourceFile(cursor)) {
      const statements = cursor.statements;
      let candidate = null;
      for (const stmt of statements) {
        if (stmt.getStart(source) >= callNode.getStart(source)) break;
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (ts.isIdentifier(decl.name) && decl.name.text === portsIdent && decl.initializer) {
              const dbArg = findSqliteQueuePortsDbArg(decl.initializer, source);
              if (dbArg) candidate = dbArg;
            }
          }
        }
      }
      if (candidate) return candidate;
    }
    cursor = cursor.parent;
  }

  // Fallback: resolve from `const <busIdent> = new EventBus(new SqliteRigEventLog(<db>))`.
  if (ts.isIdentifier(busArg)) {
    const busIdent = busArg.text;
    cursor = callNode.parent;
    while (cursor) {
      if (ts.isBlock(cursor) || ts.isSourceFile(cursor)) {
        let candidate = null;
        for (const stmt of cursor.statements) {
          if (stmt.getStart(source) >= callNode.getStart(source)) break;
          if (ts.isVariableStatement(stmt)) {
            for (const decl of stmt.declarationList.declarations) {
              if (ts.isIdentifier(decl.name) && decl.name.text === busIdent && decl.initializer) {
                const dbArg = findEventLogDbArg(decl.initializer, source);
                if (dbArg) candidate = dbArg;
              }
            }
          }
        }
        if (candidate) return candidate;
      }
      cursor = cursor.parent;
    }
  }
  return null;
}

/**
 * @param {string} text
 * @param {readonly Replacement[]} replacements
 */
function applyReplacements(text, replacements) {
  const sorted = [...replacements].sort((a, b) => b.start - a.start);
  let out = text;
  for (const r of sorted) {
    out = out.slice(0, r.start) + r.replacement + out.slice(r.end);
  }
  return out;
}

/**
 * @param {ts.SourceFile} source
 * @param {string} name
 */
function countIdentifierUsesOutsideImports(source, name) {
  let count = 0;
  /** @param {ts.Node} node */
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) return;
    if (ts.isIdentifier(node) && node.text === name) {
      // Skip property access member names like `obj.foo` and object literal keys `{ foo: 1 }`.
      const parent = node.parent;
      if (ts.isPropertyAccessExpression(parent) && parent.name === node) return;
      if (ts.isPropertyAssignment(parent) && parent.name === node) return;
      if (ts.isPropertySignature(parent) && parent.name === node) return;
      if (ts.isMethodDeclaration(parent) && parent.name === node) return;
      if (ts.isMethodSignature(parent) && parent.name === node) return;
      if (ts.isBindingElement(parent) && parent.name === node) {
        const decl = parent.parent?.parent;
        if (
          decl &&
          ts.isVariableDeclaration(decl) &&
          decl.initializer &&
          ts.isAwaitExpression(decl.initializer) &&
          ts.isCallExpression(decl.initializer.expression) &&
          decl.initializer.expression.expression.kind === ts.SyntaxKind.ImportKeyword
        ) {
          return;
        }
      }
      count += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return count;
}

/** A `new QueueRepository(bus, ports[, opts])` and its arguments, or null for any other node.
 * @param {ts.Node} node */
function queueRepositoryCall(node) {
  if (!ts.isNewExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== "QueueRepository") return null;
  const [busArg, portsArg, optsArg, extraArg] = node.arguments ?? [];
  return busArg && portsArg && !extraArg ? { node, busArg, portsArg, optsArg } : null;
}

/** The module named by `await import("<module>")`, or undefined for any other expression.
 * @param {ts.Expression | undefined} expr */
function awaitedImportModule(expr) {
  if (!expr || !ts.isAwaitExpression(expr) || !ts.isCallExpression(expr.expression)) return undefined;
  if (expr.expression.expression.kind !== ts.SyntaxKind.ImportKeyword) return undefined;
  const specifier = only(expr.expression.arguments);
  return specifier && ts.isStringLiteral(specifier) ? specifier.text : undefined;
}

/**
 * @param {string} absPath
 * @param {string} relPath
 */
function transformFile(absPath, relPath) {
  const original = readFileSync(absPath, "utf8");
  if (!original.includes("new QueueRepository")) return { changed: false, sites: 0 };

  const source = ts.createSourceFile(absPath, original, ts.ScriptTarget.Latest, true);
  /** @type {Replacement[]} */
  const replacements = [];
  /** @type {Set<string>} */
  const neededAdapters = new Set();
  /** @type {Set<string>} */
  const assignedRepoNames = new Set();

  /** @param {ts.Node} node */
  const visit = (node) => {
    const call = queueRepositoryCall(node);
    if (call) {
      const { busArg, portsArg, optsArg } = call;
      const busText = busArg.getText(source);
      const optsSuffix = optsArg ? `, ${optsArg.getText(source)}` : "";

      const directDb = isCallTo(portsArg, "sqliteQueuePorts") ? only(portsArg.arguments) : undefined;
      if (directDb) {
        const dbText = directDb.getText(source);
        replacements.push({
          start: node.getStart(source),
          end: node.getEnd(),
          replacement: `composeQueueRepository(${dbText}, ${busText}${optsSuffix})`,
        });
        neededAdapters.add("composeQueueRepository");
      } else {
        const portsText = portsArg.getText(source);
        const dbText = ts.isIdentifier(portsArg)
          ? resolvePortsDbExpr(call.node, portsArg.text, busArg, source)
          : findSqliteQueuePortsDbArg(portsArg, source) ?? findEventLogDbArg(busArg, source);
        if (!dbText) {
          const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
          throw new Error(`Unable to resolve backing db for ${relPath}:${line + 1}: ${node.getText(source)}`);
        }
        replacements.push({
          start: node.getStart(source),
          end: node.getEnd(),
          replacement: `composeQueueRepositoryFromPorts(${dbText}, ${busText}, ${portsText}${optsSuffix})`,
        });
        neededAdapters.add("composeQueueRepositoryFromPorts");
      }

      // Track variables assigned a composed QueueRepository so `let repo: QueueRepository` widens to `ComposedQueueRepository`.
      if (ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.parent.left)) {
        assignedRepoNames.add(node.parent.left.text);
      } else if (ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) {
        assignedRepoNames.add(node.parent.name.text);
      }
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  if (replacements.length === 0) return { changed: false, sites: 0 };

  // Upgrade `QueueRepository` type annotations to `ComposedQueueRepository` for variables assigned from
  // composeQueueRepository* AND for parameter/property/return annotations in files that pass composed repos
  // into adapter edges requiring ComposedQueueRepository (SqliteInboxEntries, SqliteMissionControlWriteStore,
  // createApp, occupantInvalidatorQueue, composeRigLifecycleService).
  const usesComposedEdge =
    original.includes("SqliteInboxEntries") ||
    original.includes("SqliteMissionControlWriteStore") ||
    original.includes("occupantInvalidatorQueue") ||
    original.includes("composeRigLifecycleService");

  if (assignedRepoNames.size > 0 || usesComposedEdge) {
    /** @param {ts.Node} node */
    const visitDecls = (node) => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        assignedRepoNames.has(node.name.text) &&
        node.type &&
        ts.isTypeReferenceNode(node.type) &&
        ts.isIdentifier(node.type.typeName) &&
        node.type.typeName.text === "QueueRepository"
      ) {
        replacements.push({
          start: node.type.getStart(source),
          end: node.type.getEnd(),
          replacement: "ComposedQueueRepository",
        });
        neededAdapters.add("type ComposedQueueRepository");
      } else if (
        usesComposedEdge &&
        (ts.isParameter(node) || ts.isPropertySignature(node)) &&
        node.type &&
        ts.isTypeReferenceNode(node.type) &&
        ts.isIdentifier(node.type.typeName) &&
        node.type.typeName.text === "QueueRepository"
      ) {
        replacements.push({
          start: node.type.getStart(source),
          end: node.type.getEnd(),
          replacement: "ComposedQueueRepository",
        });
        neededAdapters.add("type ComposedQueueRepository");
      }
      ts.forEachChild(node, visitDecls);
    };
    visitDecls(source);
  }

  let updated = applyReplacements(original, replacements);

  // Second pass: update imports cleanly with zero unused imports.
  const source2 = ts.createSourceFile(absPath, updated, ts.ScriptTarget.Latest, true);
  const stillUsesQueueRepository = countIdentifierUsesOutsideImports(source2, "QueueRepository") > 0;
  const stillUsesSqliteQueuePorts = countIdentifierUsesOutsideImports(source2, "sqliteQueuePorts") > 0;

  /** @type {Replacement[]} */
  const importEdits = [];
  let handledSqliteQueuePortsImport = false;
  let queueRepoImportNode = null;

  for (const stmt of source2.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const mod = stmt.moduleSpecifier.text;
    const clause = stmt.importClause;
    if (!clause || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) continue;

    if (mod.endsWith("/sqlite-queue-ports.js")) {
      handledSqliteQueuePortsImport = true;
      const existing = clause.namedBindings.elements.map((el) => el.getText(source2));
      const kept = existing.filter((spec) => {
        const clean = spec.replace(/^type\s+/, "").trim();
        if (clean === "sqliteQueuePorts" && !stillUsesSqliteQueuePorts) return false;
        return true;
      });
      for (const add of [...neededAdapters].sort()) {
        const bare = add.replace(/^type\s+/, "");
        const already = kept.some((k) => k.replace(/^type\s+/, "").trim() === bare);
        if (!already) kept.push(add);
      }
      const allType = kept.every((k) => k.startsWith("type "));
      const prefix = allType ? "import type" : "import";
      const normalized = allType ? kept.map((k) => k.replace(/^type\s+/, "")) : kept;
      importEdits.push({
        start: stmt.getStart(source2),
        end: stmt.getEnd(),
        replacement: `${prefix} { ${normalized.join(", ")} } from ${stmt.moduleSpecifier.getText(source2)};`,
      });
    } else if (mod.endsWith("/queue-repository.js")) {
      queueRepoImportNode = stmt;
      if (!stillUsesQueueRepository) {
        const kept = clause.namedBindings.elements
          .map((el) => el.getText(source2))
          .filter((spec) => spec.replace(/^type\s+/, "").trim() !== "QueueRepository");
        if (kept.length === 0) {
          // Delete entire import line including trailing newline.
          let end = stmt.getEnd();
          if (updated[end] === "\r" && updated[end + 1] === "\n") end += 2;
          else if (updated[end] === "\n") end += 1;
          importEdits.push({ start: stmt.getStart(source2), end, replacement: "" });
        } else {
          const prefix = clause.phaseModifier === ts.SyntaxKind.TypeKeyword ? "import type" : "import";
          importEdits.push({
            start: stmt.getStart(source2),
            end: stmt.getEnd(),
            replacement: `${prefix} { ${kept.join(", ")} } from ${stmt.moduleSpecifier.getText(source2)};`,
          });
        }
      }
    }
  }

  if (!handledSqliteQueuePortsImport) {
    // Handle dynamic `const { sqliteQueuePorts } = await import(".../sqlite-queue-ports.js");` destructuring (e.g. after vi.resetModules()).
    /** @param {ts.Node} node */
    const visitDynamic = (node) => {
      const decl = ts.isVariableStatement(node) ? only(node.declarationList.declarations) : undefined;
      if (decl) {
        const mod = awaitedImportModule(decl.initializer);
        if (mod !== undefined && ts.isObjectBindingPattern(decl.name)) {
          if (mod.endsWith("/sqlite-queue-ports.js")) {
            handledSqliteQueuePortsImport = true;
            const kept = decl.name.elements
              .map((el) => el.getText(source2))
              .filter((spec) => !(spec.trim() === "sqliteQueuePorts" && !stillUsesSqliteQueuePorts));
            for (const add of [...neededAdapters].sort()) {
              if (add.startsWith("type ")) continue;
              if (!kept.includes(add)) kept.push(add);
            }
            importEdits.push({
              start: decl.name.getStart(source2),
              end: decl.name.getEnd(),
              replacement: `{ ${kept.join(", ")} }`,
            });
          } else if (mod.endsWith("/queue-repository.js") && !stillUsesQueueRepository) {
            const kept = decl.name.elements
              .map((el) => el.getText(source2))
              .filter((spec) => spec.trim() !== "QueueRepository");
            if (kept.length === 0) {
              let end = node.getEnd();
              if (updated[end] === "\r" && updated[end + 1] === "\n") end += 2;
              else if (updated[end] === "\n") end += 1;
              let start = node.getStart(source2);
              while (start > 0 && (updated[start - 1] === " " || updated[start - 1] === "\t")) start -= 1;
              importEdits.push({ start, end, replacement: "" });
            } else {
              importEdits.push({
                start: decl.name.getStart(source2),
                end: decl.name.getEnd(),
                replacement: `{ ${kept.join(", ")} }`,
              });
            }
          }
        }
      }
      ts.forEachChild(node, visitDynamic);
    };
    visitDynamic(source2);
  }

  if (!handledSqliteQueuePortsImport) {
    if (!queueRepoImportNode || !ts.isStringLiteral(queueRepoImportNode.moduleSpecifier)) {
      throw new Error(`No sqlite-queue-ports or queue-repository import found in ${relPath}`);
    }
    const derivedMod = queueRepoImportNode.moduleSpecifier.text.replace(
      /\/domain\/queue-repository\.js$/,
      "/adapters/sqlite-queue-ports.js",
    );
    const items = [...neededAdapters].sort();
    const insertAt = queueRepoImportNode.getEnd();
    importEdits.push({
      start: insertAt,
      end: insertAt,
      replacement: `\nimport { ${items.join(", ")} } from "${derivedMod}";`,
    });
  }

  updated = applyReplacements(updated, importEdits);

  if (updated === original) return { changed: false, sites: 0 };
  if (!CHECK_ONLY) writeFileSync(absPath, updated, "utf8");
  return { changed: true, sites: replacements.length };
}

let filesChanged = 0;
let totalSites = 0;
const changedList = [];

for (const rootDir of TEST_ROOTS) {
  for (const abs of collectTsFiles(rootDir)) {
    const rel = path.relative(ROOT, abs).split(path.sep).join("/");
    if (SKIP_FILES.has(rel)) continue;
    const res = transformFile(abs, rel);
    if (res.changed) {
      filesChanged += 1;
      totalSites += res.sites;
      changedList.push(rel);
    }
  }
}

console.log(
  `codemod-compose-queue-repo: ${CHECK_ONLY ? "would modify" : "modified"} ${filesChanged} files (${totalSites} AST replacements)`,
);
if (CHECK_ONLY && filesChanged > 0) {
  process.exitCode = 1;
}
