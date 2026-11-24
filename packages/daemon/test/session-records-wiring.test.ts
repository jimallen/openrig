import { readdirSync, readFileSync } from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * workspaces-pocg.9 U12c slice 1: the Session aggregate's port (domain/session-records.ts) is HANDED to every consumer; startup.ts builds the adapter once, and no consumer finds it in a module.
 * Censuses over every file under src/ and test/, each a TypeScript parse (never a text match, so a comment cannot satisfy or break one), each with a positive control: the population it filtered is counted.
 */
const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const TEST = fileURLToPath(new URL("./", import.meta.url));
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
  entry.isDirectory() ? walk(nodePath.join(dir, entry.name)) : entry.isFile() && entry.name.endsWith(".ts") ? [nodePath.join(dir, entry.name)] : []);
const parse = (root: string) => walk(root).map((abs) => ({ rel: nodePath.relative(root, abs), source: ts.createSourceFile(abs, readFileSync(abs, "utf8"), ts.ScriptTarget.Latest, true) }));
const files = parse(SRC);
const testFiles = parse(TEST);

interface Site { rel: string; line: number; node: ts.CallExpression | ts.NewExpression; source: ts.SourceFile }

/** Every `new <name>(...)` in src, as its syntax node. */
function constructionsOf(name: string): Site[] {
  const found: Site[] = [];
  for (const { rel, source } of files) {
    const visit = (node: ts.Node): void => {
      if (ts.isNewExpression(node) && node.expression.getText(source) === name) found.push({ rel, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, node, source });
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

/** Every call to `createRestoreCheckService(...)` in src. */
function callsOf(name: string): Site[] {
  const found: Site[] = [];
  for (const { rel, source } of files) {
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.expression.getText(source) === name) found.push({ rel, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, node, source });
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

const isNothing = (e: ts.Expression): boolean =>
  e.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === "undefined") || ts.isVoidExpression(e);

/** Whether an expression is a real handle: the plain name `sessionRecords`, or the app context's the app context read of the `sessionRecords` key (a type assertion on the key and parentheses are looked through); never undefined, null, a conditional, `&&`, `||`. */
function namesRecords(e: ts.Expression, source: ts.SourceFile): boolean {
  if (isNothing(e)) return false;
  if (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e)) return namesRecords(e.expression, source);
  if (ts.isIdentifier(e)) return e.text === "sessionRecords";
  if (ts.isCallExpression(e)) {
    const callee = e.expression.getText(source);
    const arg = e.arguments[0];
    return /^c\.get$/.test(callee) && !!arg && namesRecords2(arg);
  }
  return false;
}
function namesRecords2(arg: ts.Expression): boolean {
  const inner = ts.isAsExpression(arg) ? arg.expression : arg;
  return ts.isStringLiteral(inner) && inner.text === "sessionRecords";
}

function propertyValue(obj: ts.ObjectLiteralExpression, key: string): ts.Expression | null {
  for (const p of obj.properties) {
    if (ts.isPropertyAssignment(p) && p.name.getText().replace(/["']/g, "") === key) return p.initializer;
    if (ts.isShorthandPropertyAssignment(p) && p.name.text === key) return p.name;
  }
  return null;
}

/** The object literal argument that carries the property: the construction's first argument, or the `opts` (last) argument of createRestoreCheckService. */
function optionsOf(site: Site): ts.ObjectLiteralExpression | null {
  const args = site.node.arguments ?? [];
  for (let i = args.length - 1; i >= 0; i--) if (ts.isObjectLiteralExpression(args[i]!)) return args[i] as ts.ObjectLiteralExpression;
  return null;
}

describe("no module-level session-records state in src", () => {
  it("nothing installs, holds or reads a session port from a module", () => {
    expect(files.length, "positive control: the census parsed the daemon's source").toBeGreaterThan(500);
    const offenders: string[] = [];
    for (const { rel, source } of files) {
      if (/\binstall\w*SessionRecords\b|\binstalledSessionRecords\b/.test(source.getFullText())) offenders.push(`${rel}: an install/installed accessor`);
      for (const statement of source.statements) {
        if (!ts.isVariableStatement(statement) || statement.declarationList.flags & ts.NodeFlags.Const) continue;
        const declared = statement.declarationList.declarations.map((d) => d.getText(source)).join(" ");
        if (/SessionRecords/.test(declared)) offenders.push(`${rel}: a module-level let/var holds ${declared.slice(0, 60)}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("the only module-level SessionRecords value is the honest unavailable one", () => {
    const port = files.find((f) => f.rel === "domain/session-records.ts")!;
    const values = port.source.statements.filter(ts.isVariableStatement).flatMap((s) => s.declarationList.declarations)
      .filter((d) => d.type?.getText(port.source) === "SessionRecords").map((d) => d.name.getText(port.source));
    expect(values).toEqual(["UNAVAILABLE_SESSION_RECORDS"]);
  });
});

/** Every class that asks who owns a session name: how many constructions src holds, and the file they are in. Each has 17 to 47 constructions in tests, so it keeps a default of
 *  UNAVAILABLE_SESSION_RECORDS and this census is what proves production passes a real one. */
const TAKERS: Array<[name: string, constructions: number, file: string]> = [
  ["RigLifecycleService", 1, "startup.ts"],
  ["RigTeardownOrchestrator", 1, "startup.ts"],
  ["SeatHandoverService", 1, "routes/seat.ts"],
  ["SeatLifecycleService", 1, "routes/seat.ts"],
];

describe("every production construction of an ownership reader hands it the session port", () => {
  it.each(TAKERS)("%s: %i construction(s) in src, each handing a real session port", (name, constructions, file) => {
    const sites = constructionsOf(name);
    expect(sites.map((s) => `${s.rel}:${s.line}`), `${name} is built ${constructions} time(s) in src (positive control: the parse found it)`).toHaveLength(constructions);
    for (const site of sites) {
      expect(site.rel).toBe(file);
      const options = optionsOf(site);
      expect(options, `${site.rel}:${site.line} new ${name}(...) takes an options object`).not.toBeNull();
      const value = propertyValue(options!, "sessionRecords");
      expect(value, `${site.rel}:${site.line} new ${name}({ sessionRecords }) is given the property`).not.toBeNull();
      expect(namesRecords(value!, site.source), `${site.rel}:${site.line} sessionRecords is the real port, not undefined or null`).toBe(true);
    }
  });

  it("createRestoreCheckService is handed the port by both route sites", () => {
    const sites = callsOf("createRestoreCheckService");
    expect(sites.map((s) => s.rel).sort(), "positive control: both call sites found").toEqual(["routes/restore-check.ts", "routes/rigs.ts"]);
    for (const site of sites) {
      const value = propertyValue(optionsOf(site)!, "sessionRecords");
      expect(value, `${site.rel}:${site.line} passes sessionRecords`).not.toBeNull();
      expect(namesRecords(value!, site.source), `${site.rel}:${site.line} sessionRecords is read from the app context`).toBe(true);
    }
  });

  it("startup.ts builds the adapter once, over the one db and the one registry, and the app deps carry it", () => {
    const builds = constructionsOf("SqliteSessionRecords");
    expect(builds.map((s) => `${s.rel}`)).toEqual(["startup.ts"]);
    expect(builds[0]!.node.arguments?.map((a) => a.getText(builds[0]!.source))).toEqual(["db", "sessionRegistry"]);
    const startup = files.find((f) => f.rel === "startup.ts")!;
    let appDeps: ts.ObjectLiteralExpression | null = null;
    const visit = (n: ts.Node): void => {
      if (ts.isVariableDeclaration(n) && n.type?.getText(startup.source) === "AppDeps" && n.initializer && ts.isObjectLiteralExpression(n.initializer)) appDeps = n.initializer;
      ts.forEachChild(n, visit);
    };
    visit(startup.source);
    expect(appDeps, "positive control: the AppDeps literal was found").not.toBeNull();
    const value = propertyValue(appDeps!, "sessionRecords");
    expect(value && namesRecords(value, startup.source), "AppDeps.sessionRecords is the built port").toBe(true);
  });
});

describe("the same-connection guards over the port (transitional, until U12d; createApp needs none: the adapter ties its registry to its db and createApp already ties the registry to the rig repository)", () => {
  /** A constructor that refuses a session port on another connection, with the class's own error text. */
  it.each([
    ["domain/rig-lifecycle-service.ts", "RigLifecycleService"],
    ["domain/rig-teardown.ts", "RigTeardownOrchestrator"],
    ["domain/seat-handover-service.ts", "SeatHandoverService"],
    ["domain/seat-lifecycle-service.ts", "SeatLifecycleService"],
  ])("%s: %s refuses a sessionRecords on another connection", (rel, cls) => {
    const { source } = files.find((f) => f.rel === rel)!;
    const klass = source.statements.find((s): s is ts.ClassDeclaration => ts.isClassDeclaration(s) && s.name?.text === cls)!;
    expect(klass, `positive control: ${cls} found in ${rel}`).toBeDefined();
    const ctor = klass.members.find(ts.isConstructorDeclaration)!;
    const guards = ctor.body!.statements.filter((st): st is ts.IfStatement => ts.isIfStatement(st) && /sessionRecords/.test(st.expression.getText(source)));
    expect(guards, `${cls}: one guard over the session port`).toHaveLength(1);
    const g = guards[0]!;
    expect(g.expression.getText(source)).toBe("deps.sessionRecords && !deps.sessionRecords.sharesConnectionWith(deps.db)");
    expect(g.thenStatement.getText(source)).toContain(`${cls}: sessionRecords must share the same db handle`);
    expect(g.thenStatement.getText(source)).toContain("throw new Error");
  });
});

describe("the standalone ownership function is gone", () => {
  it("no src or test file names findOtherSessionOwner or imports session-owner", () => {
    expect(files.length + testFiles.length, "positive control: the census parsed src and test").toBeGreaterThan(1000);
    const offenders: string[] = [];
    for (const { rel, source } of [...files.map((f) => ({ ...f, rel: `src/${f.rel}` })), ...testFiles.map((f) => ({ ...f, rel: `test/${f.rel}` }))]) {
      if (rel === "test/session-records-wiring.test.ts") continue;
      const visit = (n: ts.Node): void => {
        if (ts.isIdentifier(n) && n.text === "findOtherSessionOwner") offenders.push(`${rel}: identifier findOtherSessionOwner`);
        if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier) && /session-owner(\.js)?$/.test(n.moduleSpecifier.text)) offenders.push(`${rel}: imports session-owner`);
        ts.forEachChild(n, visit);
      };
      visit(source);
    }
    expect(offenders).toEqual([]);
  });
});
