import ts from "typescript";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { sqliteStartupReadPorts } from "../src/adapters/sqlite-startup-read-ports.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { must } from "./helpers/must.js";

it("accounts for each production startup reader constructor and composition-root call", () => {
  const root = path.resolve(import.meta.dirname, "../../..");
  const files = execFileSync("git", ["ls-files", "packages"], { cwd: root, encoding: "utf8" }).trim().split("\n").filter((file) => /^packages\/[^/]+\/src\/.*\.[cm]?[jt]sx?$/.test(file));
  expect(files.length).toBeGreaterThan(0);
  const constructors: string[] = [];
  const factoryCalls: string[] = [];
  for (const file of files) {
    const text = readFileSync(path.join(root, file), "utf8");
    for (const match of text.matchAll(/\bnew\s+Sqlite(?:SeatStartupRecords|StartupRigNames|CeremonyEvidence|RehydrateSnapshotFacts)\s*\(/g)) constructors.push(`${file}:${match[0]}`);
    for (const match of text.matchAll(/\bsqliteStartupReadPorts\s*\(/g)) {
      if (file.endsWith("/adapters/sqlite-startup-read-ports.ts") && text.slice(Math.max(0, match.index - 20), match.index).includes("function ")) continue;
      factoryCalls.push(file);
    }
  }
  console.log(`startup reader census population=${String(files.length)} constructors=${String(constructors.length)} calls=${String(factoryCalls.length)}`);
  expect(constructors).toEqual([
    "packages/daemon/src/adapters/sqlite-restore-composition.ts:new SqliteSeatStartupRecords(",
    "packages/daemon/src/adapters/sqlite-startup-read-ports.ts:new SqliteRehydrateSnapshotFacts(",
    "packages/daemon/src/adapters/sqlite-startup-read-ports.ts:new SqliteSeatStartupRecords(",
    "packages/daemon/src/adapters/sqlite-startup-read-ports.ts:new SqliteStartupRigNames(",
    "packages/daemon/src/adapters/sqlite-startup-read-ports.ts:new SqliteCeremonyEvidence(",
  ]);
  expect(factoryCalls).toEqual(["packages/daemon/src/startup.ts"]);
});

it("builds rig repository, snapshot capture and both startup-reader paths on the same production connection", () => {
  const source = ts.createSourceFile("startup.ts", readFileSync(path.resolve(import.meta.dirname, "../src/startup.ts"), "utf8"), ts.ScriptTarget.Latest, true);
  const found: Record<string, string[]> = { RigRepository: [], SqliteSeatRehydrateCapture: [], sqliteStartupReadPorts: [], composeRestoreOrchestrator: [] };
  const aliases: Map<string, string> = new Map();
  const ambiguous: Set<string> = new Set();
  const collectAliases = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isIdentifier(node.initializer)) {
      if (aliases.has(node.name.text)) ambiguous.add(node.name.text);
      else aliases.set(node.name.text, node.initializer.text);
    }
    ts.forEachChild(node, collectAliases);
  };
  collectAliases(source);
  const connection = (expression: string): string => {
    const visited: Set<string> = new Set();
    while (expression !== "db" && aliases.has(expression) && !ambiguous.has(expression) && !visited.has(expression)) {
      visited.add(expression);
      expression = must(aliases.get(expression));
    }
    return expression;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "composeRigRepository") {
      must(found["RigRepository"]).push(connection(node.arguments[0]?.getText(source) ?? "missing"));
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "SqliteSeatRehydrateCapture") {
      const arg = node.arguments?.[0];
      const db = arg && ts.isObjectLiteralExpression(arg) ? arg.properties.find((p) => p.name?.getText(source) === "db") : undefined;
      must(found["SqliteSeatRehydrateCapture"]).push(connection(db && ts.isShorthandPropertyAssignment(db) ? db.name.text : db && ts.isPropertyAssignment(db) ? db.initializer.getText(source) : "missing"));
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "sqliteStartupReadPorts") must(found["sqliteStartupReadPorts"]).push(connection(node.arguments[0]?.getText(source) ?? "missing"));
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "composeRestoreOrchestrator") {
      const arg = node.arguments[0];
      const db = arg && ts.isObjectLiteralExpression(arg) ? arg.properties.find((p) => p.name?.getText(source) === "db") : undefined;
      must(found["composeRestoreOrchestrator"]).push(connection(db && ts.isShorthandPropertyAssignment(db) ? db.name.text : db && ts.isPropertyAssignment(db) ? db.initializer.getText(source) : "missing"));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  expect(found).toEqual({ RigRepository: ["db"], SqliteSeatRehydrateCapture: ["db"], sqliteStartupReadPorts: ["db"], composeRestoreOrchestrator: ["db"] });
  // Follow the composition: the checked records instance must be the one passed to the domain repository.
  const rigComposition = ts.createSourceFile("compose-rig-repository.ts", readFileSync(path.resolve(import.meta.dirname, "../src/adapters/compose-rig-repository.ts"), "utf8"), ts.ScriptTarget.Latest, true);
  const rigConstructors: string[] = [];
  const findRigConstructors = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)
        && ["RigRepository", "SqliteRigRepositoryRecords"].includes(node.expression.text)) {
      rigConstructors.push(`${node.expression.text}:${node.arguments?.[0]?.getText(rigComposition) ?? "missing"}`);
    }
    ts.forEachChild(node, findRigConstructors);
  };
  findRigConstructors(rigComposition);
  expect(rigConstructors).toEqual(["SqliteRigRepositoryRecords:db", "RigRepository:this.#connection"]);
  const composition = ts.createSourceFile("sqlite-restore-composition.ts", readFileSync(path.resolve(import.meta.dirname, "../src/adapters/sqlite-restore-composition.ts"), "utf8"), ts.ScriptTarget.Latest, true);
  const readers: string[] = [];
  const findReaders = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "SqliteSeatStartupRecords") readers.push(node.arguments?.[0]?.getText(composition) ?? "missing");
    ts.forEachChild(node, findReaders);
  };
  findReaders(composition);
  expect(composition.text).toContain("const { db } = deps;");
  expect(readers).toEqual(["db"]);
});

it("binds SqliteCeremonyEvidence inside sqliteStartupReadPorts to the caller's exact database connection (k388)", () => {
  const portsSource = ts.createSourceFile(
    "sqlite-startup-read-ports.ts",
    readFileSync(path.resolve(import.meta.dirname, "../src/adapters/sqlite-startup-read-ports.ts"), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const ceremonyArgs: string[] = [];
  const visitPorts = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "SqliteCeremonyEvidence") {
      ceremonyArgs.push(node.arguments?.[0]?.getText(portsSource) ?? "missing");
    }
    ts.forEachChild(node, visitPorts);
  };
  visitPorts(portsSource);
  expect(ceremonyArgs).toEqual(["db"]);

  const db = createFullTestDb();
  try {
    const id = mintQitemId("qitem-k388-same-db-probe");
    db.prepare(
      "INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body, tags) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(id, "2026-12-15T00:00:00.000Z", "2026-12-15T00:00:00.000Z", "exec-cos@openrig", "build-impl3@openrig", "pending", "probe", JSON.stringify(["k388"]));
    const ports = sqliteStartupReadPorts(db);
    expect(ports.ceremonyEvidence.lineageMember(id)).toEqual({ qitemId: id, handedOffFrom: null, tags: ["k388"] });
  } finally {
    db.close();
  }
});
