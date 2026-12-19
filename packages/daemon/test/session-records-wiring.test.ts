import { readdirSync, readFileSync } from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { censusTimeout } from "./helpers/wait-timeout.js";
import { must } from "./helpers/must.js";
// workspaces-8or4: this census costs 51.8 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(51_800) });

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
  for (let i = args.length - 1; i >= 0; i--) {
    const arg = must(args[i]);
    if (ts.isObjectLiteralExpression(arg)) return arg;
  }
  return null;
}

/** TYPE-BASED census of module-scope session-port holders (workspaces-pocg.9 U12c-1; CoS ruling 2026-11-24 10:07Z: "stop matching syntax, each round adds a spelling a pattern misses").
 *  The TypeScript checker answers one question per module-scope value: is its type assignable to SessionRecords, or does it hold one (a union member, a property to depth 2, an array/Map/Set/Promise
 *  element, a class static)? The spelling is irrelevant: an annotation, an alias import (`as P`), an unannotated structural object, a destructured binding, an `export default expression`, a let, a var.
 *  Scanned: every variable declaration at module scope (every name of a destructuring pattern), every `export default <expression>`, every class (its statics). Functions and imports are not holders: a factory
 *  that returns a port is how a port is built, and an import is the same value as its declaration, which is scanned in its own file. The allowed holders are the composition root (startup.ts, whose module
 *  scope the census does not read) and the one sentinel declaration, UNAVAILABLE_SESSION_RECORDS in domain/session-records.ts. */
interface PortCensus { holders: string[]; examined: number }

function portCensus(program: ts.Program, srcRoot: string, allow: (rel: string, name: string) => boolean): PortCensus {
  const checker = program.getTypeChecker();
  const portSource = program.getSourceFiles().find((f) => nodePath.relative(srcRoot, f.fileName) === nodePath.join("domain", "session-records.ts"));
  const portSymbol = portSource && checker.getSymbolAtLocation(portSource) && checker.getExportsOfModule(must(checker.getSymbolAtLocation(portSource))).find((s) => s.name === "SessionRecords");
  if (!portSymbol) throw new Error("the census cannot find SessionRecords in domain/session-records.ts");
  const portType = checker.getDeclaredTypeOfSymbol(portSymbol);

  // The checker's answers below are pure per type, and one module-scope value reaches thousands of types (a framework app object: 6 M visits over 213 k distinct types, measured at 6e670a19a). Asking
  // each question once per type, not once per visit, is what keeps this census inside its limit under gate load; every rule in `holds` is unchanged.
  const assignable: Map<ts.Type, boolean> = new Map();
  const required = checker.getPropertiesOfType(portType).filter((property) => !(property.flags & ts.SymbolFlags.Optional)).map((property) => property.name);
  if (required.length === 0) throw new Error("the census cannot read SessionRecords' members");
  const isPort = (type: ts.Type): boolean => {
    let answer = assignable.get(type);
    if (answer === undefined) {
      // An object type is assignable to the port only if it has every required member the port has; that name check is cheap and the full assignability question is asked only of the survivors.
      answer = type.flags & ts.TypeFlags.Object && !required.every((name) => checker.getPropertyOfType(type, name)) ? false : checker.isTypeAssignableTo(type, portType);
      assignable.set(type, answer);
    }
    return answer;
  };
  const propertiesOf: Map<ts.Type, ts.Symbol[]> = new Map();
  const propertiesOfType = (type: ts.Type): ts.Symbol[] => {
    let list = propertiesOf.get(type);
    if (!list) { list = checker.getPropertiesOfType(type).filter((property) => property.name !== "prototype"); propertiesOf.set(type, list); }
    return list;
  };
  const propertyTypes: Map<ts.Symbol, ts.Type | null> = new Map();
  const typeOf = (property: ts.Symbol): ts.Type | null => {
    let known = propertyTypes.get(property);
    if (known === undefined) {
      const declaration = property.valueDeclaration ?? property.declarations?.[0];
      known = declaration ? checker.getTypeOfSymbolAtLocation(property, declaration) : null;
      propertyTypes.set(property, known);
    }
    return known;
  };
  // A walk answers "does this type, to this depth, hold a port". `true` is a real path and is kept. `false` is kept only when no cycle cut (a type already on the walk's `seen` set) happened inside it, because a
  // cut false is "not yet explored here", not "does not hold".
  const answers: Map<ts.Type, [boolean | undefined, boolean | undefined, boolean | undefined]> = new Map();
  let cuts = 0;
  const holds = (type: ts.Type, depth: number, seen: Set<ts.Type>): boolean => {
    const known = answers.get(type)?.[depth];
    if (known !== undefined) return known;
    const cutsBefore = cuts;
    const answer = walk(type, depth, seen);
    if (answer || cuts === cutsBefore) {
      let slot = answers.get(type);
      if (!slot) { slot = [undefined, undefined, undefined]; answers.set(type, slot); }
      slot[depth] = answer;
    }
    return answer;
  };
  const walk = (type: ts.Type, depth: number, seen: Set<ts.Type>): boolean => {
    if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) return false;
    if (seen.has(type)) { cuts++; return false; }
    seen.add(type);
    if (isPort(type)) return true;
    if (type.isUnionOrIntersection()) return type.types.some((t) => holds(t, depth, seen));
    if (depth === 0 || !(type.flags & ts.TypeFlags.Object)) return false;
    const isClassValue = type.getConstructSignatures().length > 0;
    if (type.getCallSignatures().length > 0 && !isClassValue) return false;
    if (checker.isArrayType(type) || checker.isTupleType(type) || (((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference) !== 0)) {
      if (checker.getTypeArguments(type as ts.TypeReference).some((t) => holds(t, depth - 1, seen))) return true;
    }
    // A type declared only in declaration files (node:, a framework, the lib) can reach a project type only through its type arguments, which were walked above; its own members are the library's. Skipping them is
    // what stops a framework app object from dragging the walk through hundreds of thousands of its own types (measured at 6e670a19a: 213 k distinct types, most of the 17 s). A project class that extends one is
    // declared in the project and is walked.
    const symbol = (type as { symbol?: ts.Symbol }).symbol;
    const declarations = symbol?.declarations;
    if (declarations && declarations.length > 0 && declarations.every((declaration) => declaration.getSourceFile().isDeclarationFile)) return false;
    const properties = propertiesOfType(type);
    if (properties.some((property) => { const t = typeOf(property); return t !== null && holds(t, depth - 1, seen); })) return true;
    // workspaces-pocg.9.13: a port held behind a closure. The state is a variable inside a function, so no module-scope name reaches it; what the module's value shows is a way to GIVE a port out (a call signature that
    // returns one) and a way to TAKE one in (a call signature with a port parameter) on the same object: a get/set box. A lone function (a factory, or an ordinary function handed a port) has only one of the two and is not flagged.
    const functions = properties.map(typeOf).filter((t): t is ts.Type => t !== null && t.getCallSignatures().length > 0);
    const gives = functions.some((fn) => fn.getCallSignatures().some((signature) => holds(signature.getReturnType(), depth - 1, new Set())));
    const takes = functions.some((fn) => fn.getCallSignatures().some((signature) => signature.getParameters().some((parameter) => {
      const t = typeOf(parameter);
      return t !== null && holds(t, depth - 1, new Set());
    })));
    return gives && takes;
  };
  const holdsPort = (type: ts.Type): boolean => holds(type, 2, new Set());

  const holders: string[] = [];
  let examined = 0;
  const names = (name: ts.BindingName): ts.Identifier[] =>
    ts.isIdentifier(name) ? [name] : name.elements.flatMap((e) => (ts.isOmittedExpression(e) ? [] : names(e.name)));
  for (const source of program.getSourceFiles()) {
    const rel = nodePath.relative(srcRoot, source.fileName);
    if (source.isDeclarationFile || rel.startsWith("..") || rel === "startup.ts") continue;
    for (const statement of source.statements) {
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          for (const id of names(declaration.name)) {
            examined++;
            if (allow(rel, id.text)) continue;
            if (holdsPort(checker.getTypeAtLocation(id))) holders.push(`${rel}: module-level \`${id.text}\` holds a SessionRecords`);
          }
        }
      } else if (ts.isExportAssignment(statement)) {
        examined++;
        if (holdsPort(checker.getTypeAtLocation(statement.expression))) holders.push(`${rel}: the default export holds a SessionRecords`);
      } else if (ts.isClassDeclaration(statement) && statement.name) {
        examined++;
        const symbol = checker.getSymbolAtLocation(statement.name);
        if (symbol && holdsPort(checker.getTypeOfSymbolAtLocation(symbol, statement))) holders.push(`${rel}: class \`${statement.name.text}\` holds a SessionRecords`);
      }
    }
  }
  return { holders, examined };
}

const DAEMON_TSCONFIG = fileURLToPath(new URL("../tsconfig.json", import.meta.url));
const daemonConfig = must(ts.getParsedCommandLineOfConfigFile(DAEMON_TSCONFIG, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: (d) => { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n")); } }));
const daemonProgram = ts.createProgram({ rootNames: daemonConfig.fileNames, options: { ...daemonConfig.options, noEmit: true } });
const sentinelOnly = (rel: string, name: string): boolean => rel === nodePath.join("domain", "session-records.ts") && name === "UNAVAILABLE_SESSION_RECORDS";

/** A fixture program: the real domain/session-records.ts (and what it imports, read from disk) plus virtual files laid out under src/, so a fixture spells a holder the way a regression would. */
function fixtureCensus(fixtures: Record<string, string>, allow: (rel: string, name: string) => boolean = sentinelOnly): PortCensus {
  const virtual = new Map(Object.entries(fixtures).map(([rel, text]) => [nodePath.join(SRC, rel), text]));
  const options = { ...daemonConfig.options, noEmit: true };
  const host = ts.createCompilerHost(options);
  const real = { fileExists: host.fileExists.bind(host), readFile: host.readFile.bind(host), getSourceFile: host.getSourceFile.bind(host) };
  host.fileExists = (f) => virtual.has(f) || real.fileExists(f);
  host.readFile = (f) => virtual.get(f) ?? real.readFile(f);
  host.getSourceFile = (f, lang, onError, shouldCreate) => (virtual.has(f) ? ts.createSourceFile(f, must(virtual.get(f)), lang, true) : real.getSourceFile(f, lang, onError, shouldCreate));
  const program = ts.createProgram({ rootNames: [nodePath.join(SRC, "domain", "session-records.ts"), ...virtual.keys()], options, host });
  return portCensus(program, SRC, allow);
}
const IMPORTS = `import { UNAVAILABLE_SESSION_RECORDS, type SessionRecords } from "./session-records.js";\n`;
const STRUCTURAL = `{ setRestorePolicy: () => undefined, restoreBindingName: () => null, restoreSession: () => null, latestRestoreIdentity: () => null, restoreResume: () => null, latestRestoreSession: () => null, statusOfSession: () => undefined, sessionNameLookup: { matches: () => [], wakeSessionsBySeat: () => [], latest: () => null, newestRunningSeat: () => null, runningSeatOnNode: () => null, absenceTarget: () => undefined, deliveryMeta: () => undefined, bindingNode: () => null, running: () => false, runningSeat: () => null, composedSeats: () => [], isNodeArchived: () => false, rigFacts: () => [] }, claimedSessions: () => ({ exact: false, matches: [] }), latestSessionIdByCreation: () => null, hasOtherLiveSessionNamed: () => false, claimedLiveNamesExcept: () => [], fallbackSession: () => null, bindingsAndSessionsForName: () => ({ bindings: [], sessions: [] }), sessionsOfSeat: () => [], liveSessionsOfSeatExcept: () => [], resumeRotationRecorded: () => false, markDetached: () => ({ ok: true as const }), markSuperseded: () => ({ ok: true as const }), captureBindingOf: () => null, bindingOf: () => null, sessionsOfRig: () => [], deliberatelyStoppedIdsOfRig: () => new Set<string>(), previewSessionsOfNodes: () => [], currentGenerationsOfRig: () => [], latestSessionOf: () => null, latestLiveSessionsOfRig: () => [], rigsWithLatestRunningSessions: () => [], runningTranscriptCaptures: () => [], olderLiveSessionsOfRig: () => [], supersededLiveSessionsOfRig: () => [], claimedLiveSessionNamesOfRig: () => new Map<string, Set<string>>(), runtimeOfSessionName: () => null, hasSessionHistory: () => false, latestSessionWasIntentionallyStopped: () => false, launchedCodeModeOf: () => false, launchedClaudeHomeOf: () => null, sessionByName: () => null, sessionCodeModeOf: () => false, conversationCodeModeOf: () => false, recordCodeMode: () => undefined, currentTenureOf: () => null, tenureBootOf: () => null, generationRegisteredOn: () => false, mintTenure: () => { throw new Error("x"); }, currentGenerationOfSessionName: () => null, resumeTokenOf: () => null, recapResumeTokenOf: () => null, clearResumeToken: () => undefined, resumeTokenMatches: () => false, sessionRowsHoldingResumeToken: () => [], resumeFactsOf: () => null, continuityOutcomeOfSession: () => null, findResumeContextByName: () => null, recordResumeAttempt: () => false, setResumeUnproven: () => false, confirmResumeProven: () => false, markResumeProbeResult: () => undefined, restampResumeFreshness: () => false, armedResumeLaunch: () => null, recordResumeLaunch: () => undefined, recordResumeLaunchProcess: () => undefined, claudeResumeRotatedFrom: () => false, writeResumeToken: () => ({ written: true as const }), tenureLedgerAvailable: () => true, transition: () => ({ ok: true as const }), markIntentionallyStopped: () => ({ ok: true as const }), restoreStatus: () => ({ ok: true as const }), transitionStartup: () => ({ ok: true as const }), registerSession: () => { throw new Error("fixture"); }, registerClaimedSession: () => { throw new Error("fixture"); }, resumeIdentityFacts: () => ({ tenure: { readable: true as const, currentGeneration: null, generationRegistered: false }, forkClaimsHeldToken: false, tokenHeldByAnotherRow: false, armedLaunch: null }), applyResumeIdentityWrite: () => false }`;

describe("no module-level session-records state in src", () => {
  it("nothing installs, holds or reads a session port from a module", () => {
    expect(files.length, "positive control: the census parsed the daemon's source").toBeGreaterThan(500);
    const offenders: string[] = [];
    for (const { rel, source } of files) {
      if (/\binstall\w*SessionRecords\b|\binstalledSessionRecords\b/.test(source.getFullText())) offenders.push(`${rel}: an install/installed accessor`);
    }
    const census = portCensus(daemonProgram, SRC, sentinelOnly);
    expect(census.examined, "positive control: the checker walked the daemon's module-scope values").toBeGreaterThan(1000);
    offenders.push(...census.holders);
    expect(offenders).toEqual([]);
  });

  it("the only module-level SessionRecords value is the honest unavailable one", () => {
    const census = portCensus(daemonProgram, SRC, () => false);
    expect(census.holders, "positive control: with nothing allowed the census sees exactly the sentinel, so the checker does recognise a port").toEqual([
      "domain/session-records.ts: module-level `UNAVAILABLE_SESSION_RECORDS` holds a SessionRecords",
    ]);
  });

  /** Each is a spelling a text or syntax census missed or could miss; the census reads types, so all are held. verify-qa's mutants M1 (typed const), M2 (typed const), M3 (aliased structural default). */
  it.each([
    ["a typed const of the sentinel (verify-qa M1/M2)", `${IMPORTS}export const sharedSessionRecords: SessionRecords = UNAVAILABLE_SESSION_RECORDS;`],
    ["an aliased structural port exported default (verify-qa M3)", `import type { SessionRecords as P } from "./session-records.js";\nconst modulePort: P = ${STRUCTURAL};\nexport default modulePort;`, 2],
    ["an unannotated structural object exported default", `export default ${STRUCTURAL};`],
    ["an untyped const alias of the sentinel", `${IMPORTS}const shared = UNAVAILABLE_SESSION_RECORDS;\nexport { shared };`],
    ["a let with a union", `${IMPORTS}export let held: SessionRecords | undefined;`],
    ["a var", `${IMPORTS}var held = UNAVAILABLE_SESSION_RECORDS;\nexport { held };`],
    ["a destructured binding", `${IMPORTS}const { port } = { port: UNAVAILABLE_SESSION_RECORDS };\nexport { port };`],
    ["a property of an object", `${IMPORTS}export const holder = { port: UNAVAILABLE_SESSION_RECORDS };`],
    ["a property two levels down", `${IMPORTS}export const holder = { inner: { port: UNAVAILABLE_SESSION_RECORDS } };`],
    ["an array element", `${IMPORTS}export const ports = [UNAVAILABLE_SESSION_RECORDS];`],
    ["a Map value", `${IMPORTS}export const byRig = new Map<string, SessionRecords>();`],
    ["a type first met at the depth limit and then nearer the surface (the walk's memory is per depth)", `${IMPORTS}const shared = { port: UNAVAILABLE_SESSION_RECORDS };\nexport const deep = { l1: { l2: shared } };\nexport const direct = { holder: shared };`, 2],
    ["a Set element", `${IMPORTS}export const ports = new Set<SessionRecords>();`],
    ["a WeakMap value", `${IMPORTS}export const byKey = new WeakMap<object, SessionRecords>();`],
    ["a Promise of a port", `${IMPORTS}export const pending: Promise<SessionRecords> = Promise.resolve(UNAVAILABLE_SESSION_RECORDS);`],
    ["a library generic inside an object", `${IMPORTS}export const holder = { cache: new Map<string, SessionRecords>() };`],
    ["a project class extending a library class (the class is the project's, so its members are walked)", `${IMPORTS}export class Cache extends Map<string, number> { port = UNAVAILABLE_SESSION_RECORDS; }\nexport const cache = new Cache();`],
    ["a class static", `${IMPORTS}export class Holder { static port = UNAVAILABLE_SESSION_RECORDS; }`],
    ["a default export of a call", `${IMPORTS}declare function build(): SessionRecords;\nexport default build();`],
    ["a default export of the sentinel", `${IMPORTS}export default UNAVAILABLE_SESSION_RECORDS;`],
    // workspaces-pocg.9.13: a port held behind a closure, with state the module scope never names. CoS mutant 2026-11-24, appended to rig-teardown.ts, survived 35/35 before the rule followed call signatures.
    ["a get/set box built by an IIFE (the CoS mutant)", `${IMPORTS}export const recordsBox = (() => { let held: SessionRecords = UNAVAILABLE_SESSION_RECORDS; return { get: () => held, set: (next: SessionRecords) => { held = next; } }; })();`],
    ["a get/set box of method shorthand", `${IMPORTS}export const box = (() => { let held: SessionRecords = UNAVAILABLE_SESSION_RECORDS; return { get(): SessionRecords { return held; }, set(next: SessionRecords): void { held = next; } }; })();`],
    ["a get/set box with a nullable getter", `${IMPORTS}export const box = (() => { let held: SessionRecords | null = null; return { current: (): SessionRecords | null => held, install: (next: SessionRecords | null): void => { held = next; } }; })();`],
    ["a get/set box one level down", `${IMPORTS}const make = () => { let held: SessionRecords = UNAVAILABLE_SESSION_RECORDS; return { get: () => held, set: (next: SessionRecords) => { held = next; } }; };\nexport const wiring = { records: make() };`],
  ])("the census flags %s (positive control)", (_label, text, holders = 1) => {
    const census = fixtureCensus({ "domain/fixture.ts": text });
    expect(census.holders.filter((h) => h.startsWith("domain/fixture.ts:")), `${_label}: ${String(holders)} holder(s), the declaration and, for a default export of one, the export`).toHaveLength(holders);
  });

  it.each([
    ["an unrelated const", `export const MAX = 3;`],
    ["a function-scope const", `${IMPORTS}export function f(): SessionRecords { const port = UNAVAILABLE_SESSION_RECORDS; return port; }`],
    ["a factory that returns a port", `${IMPORTS}export const make = (): SessionRecords => UNAVAILABLE_SESSION_RECORDS;`],
    ["an any-typed const", `export const loose: any = 1;`],
    ["a re-export of the sentinel value itself", `export { UNAVAILABLE_SESSION_RECORDS as same } from "./session-records.js";`],
    ["an object with no port inside", `export const config = { name: "x", limits: [1, 2], nested: { ok: true } };`],
    // workspaces-pocg.9.13: what the closure rule must NOT flag. An exported function that takes a SessionRecords parameter is how a caller is handed the port (decided here, recorded in the bead): the rule reads a module-level VALUE that both gives a port out and takes one in, never a lone function.
    ["an exported arrow function that takes a SessionRecords parameter", `${IMPORTS}export const use = (records: SessionRecords): void => { void records; };`],
    ["an object of functions that each only take a SessionRecords parameter", `${IMPORTS}export const handlers = { a: (records: SessionRecords): void => undefined, b: (records: SessionRecords, n: number): number => n };`],
    ["a closure that only gives a port out (nothing can install one)", `${IMPORTS}export const reader = (() => { const held: SessionRecords = UNAVAILABLE_SESSION_RECORDS; return { get: () => held }; })();`],
  ])("the census does not flag %s (negative control)", (_label, text) => {
    const census = fixtureCensus({ "domain/fixture.ts": text });
    expect(census.holders.filter((h) => h.startsWith("domain/fixture.ts:")), _label).toEqual([]);
    expect(census.examined, "positive control: the fixture program was scanned").toBeGreaterThan(0);
  });

  it("the sentinel is held only by its declaration: the same declaration in another file is flagged", () => {
    const census = fixtureCensus({ "domain/other.ts": `${IMPORTS}export const UNAVAILABLE_SESSION_RECORDS_COPY: SessionRecords = UNAVAILABLE_SESSION_RECORDS;` });
    expect(census.holders.filter((h) => h.startsWith("domain/other.ts:")), "scoped to the fixture file: the fixture program also reads real src files through type imports").toEqual(["domain/other.ts: module-level `UNAVAILABLE_SESSION_RECORDS_COPY` holds a SessionRecords"]);
  });

  it("the composition root (startup.ts) is the one place the census does not read", () => {
    const census = fixtureCensus({ "startup.ts": `${IMPORTS}export const built: SessionRecords = UNAVAILABLE_SESSION_RECORDS;` });
    expect(census.holders.filter((h) => h.startsWith("startup.ts:")), "scoped to the fixture file: the fixture program also reads real src files through type imports").toEqual([]);
    const control = fixtureCensus({ "domain/startup.ts": `${IMPORTS}export const built: SessionRecords = UNAVAILABLE_SESSION_RECORDS;` });
    expect(control.holders.filter((h) => h.startsWith("domain/startup.ts:")), "positive control: the same line one folder down is not the composition root and is flagged").toHaveLength(1);
  });
});

/** Every class that asks who owns a session name: how many constructions src holds, the edge composer that builds it, and the startup call that supplies sessionRecords. Each has 17 to 47 constructions in tests, so it keeps a default of
 *  UNAVAILABLE_SESSION_RECORDS and this census is what proves production passes a real one. */
const TAKERS: [name: string, composer: string, constructions: number, callerFile: string, serviceFile: string][] = [
  ["RigLifecycleService", "composeRigLifecycleService", 1, "startup.ts", "domain/rig-lifecycle-service.ts"],
  ["RigTeardownOrchestrator", "composeRigTeardownOrchestrator", 1, "startup.ts", "domain/rig-teardown.ts"],
];

describe("every production construction of an ownership reader hands it the session port", () => {
  it.each(TAKERS)("%s: %s (%i site) hands a real session port from %s through the edge composer", (name, composer, constructions, callerFile, serviceFile) => {
    const calls = callsOf(composer);
    expect(calls.map((s) => `${s.rel}:${String(s.line)}`), `${composer} is called ${String(constructions)} time(s) in src (positive control: the parse found it)`).toHaveLength(constructions);
    for (const site of calls) {
      expect(site.rel).toBe(callerFile);
      const options = optionsOf(site);
      expect(options, `${site.rel}:${String(site.line)} ${composer}(...) takes an options object`).not.toBeNull();
      const value = propertyValue(must(options), "sessionRecords");
      expect(value, `${site.rel}:${String(site.line)} ${composer}(..., { sessionRecords }) is given the property`).not.toBeNull();
      expect(namesRecords(must(value), site.source), `${site.rel}:${String(site.line)} sessionRecords is the real port, not undefined or null`).toBe(true);
    }
    const builds = constructionsOf(name);
    expect(builds.map((s) => s.rel)).toEqual(["adapters/sqlite-lifecycle-b-composition.ts"]);
    const [build] = builds;
    if (build === undefined) throw new Error(`missing ${name} construction`);
    const buildOptions = optionsOf(build);
    expect(buildOptions, `${build.rel}:${String(build.line)} new ${name}(...) takes an options object`).not.toBeNull();
    expect(propertyValue(must(buildOptions), "sessionRecords")?.getText(build.source)).toBe("deps.sessionRecords");
    const service = must(files.find((f) => f.rel === serviceFile)).source.getFullText();
    expect(service).toContain("this.sessionRecords = deps.sessionRecords");
  });

  it("the handover route passes session records through its edge composer to the service", () => {
    const calls = callsOf("composeSeatHandoverService");
    expect(calls.map((site) => site.rel)).toEqual(["routes/seat.ts"]);
    const route = must(calls[0]);
    const value = propertyValue(must(optionsOf(route)), "sessionRecords");
    expect(value && namesRecords(value, route.source)).toBe(true);
    const builds = constructionsOf("SeatHandoverService");
    expect(builds.map((site) => site.rel)).toEqual(["adapters/sqlite-seat-services-composition.ts"]);
    expect(must(builds[0]).node.getText(must(builds[0]).source)).toContain("...deps");
    const service = must(files.find((f) => f.rel === "domain/seat-handover-service.ts")).source.getFullText();
    expect(service).toContain("this.sessionRecords = deps.sessionRecords");
  });

  it("the lifecycle route receives the startup-composed store containing session records", () => {
    const sites = constructionsOf("SeatLifecycleService");
    expect(sites.map((site) => site.rel)).toEqual(["routes/seat.ts"]);
    const site = must(sites[0]);
    const store = propertyValue(must(optionsOf(site)), "store");
    expect(store, "the lifecycle route supplies the checked store").not.toBeNull();
    expect(must(store).getText(site.source)).toContain("seatLifecycleStore");
    const startup = must(files.find((file) => file.rel === "startup.ts")).source.getFullText();
    expect(startup).toContain("sqliteSeatLifecycleStore(db, { composedRigRepo, sessionRecords, eventBus, seatWriter, activityStore: agentActivityStore })");
    const adapter = readFileSync(nodePath.resolve(import.meta.dirname, "../src/adapters/sqlite-seat-lifecycle-ports.ts"), "utf-8");
    expect(adapter).toContain("readonly rigRepo = deps.composedRigRepo.repository");
    const lifecycle = must(files.find((file) => file.rel === "domain/seat-lifecycle-service.ts")).source.getFullText();
    expect(lifecycle).toContain("deps.store.sessionRecords");
  });

  it("createRestoreCheckService is handed the port by both route sites", () => {
    const sites = callsOf("createRestoreCheckService");
    expect(sites.map((s) => s.rel).sort(), "positive control: both call sites found").toEqual(["routes/restore-check.ts", "routes/rigs.ts"]);
    for (const site of sites) {
      const value = propertyValue(must(optionsOf(site)), "sessionRecords");
      expect(value, `${site.rel}:${String(site.line)} passes sessionRecords`).not.toBeNull();
      expect(namesRecords(must(value), site.source), `${site.rel}:${String(site.line)} sessionRecords is read from the app context`).toBe(true);
    }
  });

  it("restore-check gets the one production inventory composed over the daemon db", () => {
    const sites = callsOf("createRestoreCheckService");
    expect(files.length).toBeGreaterThan(0);
    expect(sites.map((site) => site.rel).sort()).toEqual(["routes/restore-check.ts", "routes/rigs.ts"]);
    for (const site of sites) {
      expect(site.node.arguments?.[2]?.getText(site.source), `${site.rel}:${String(site.line)} inventory argument`).toBe("seatInventoryOf(c)");
    }
    const builds = constructionsOf("SeatInventoryService");
    expect(builds.map((site) => site.rel)).toEqual(["startup.ts"]);
    expect(must(builds[0]).node.getText(must(builds[0]).source)).toContain("facts: seatInventoryFacts");
    const factBuilds = constructionsOf("SqliteSeatInventoryFacts");
    expect(factBuilds.map((site) => site.rel).sort()).toEqual(["adapters/sqlite-restore-composition.ts", "startup.ts"]);
    for (const site of factBuilds) expect(site.node.getText(site.source)).toBe("new SqliteSeatInventoryFacts(db, new SqliteSeatReader(db))");
    const transports = constructionsOf("SessionTransport");
    expect(transports.map((site) => site.rel).sort()).toEqual(["adapters/sqlite-session-transport-composition.ts"]);
    for (const site of transports) {
      const opts = optionsOf(site);
      expect(opts, `${site.rel}:${String(site.line)} options`).not.toBeNull();
      expect(opts && propertyValue(opts, "seatInventoryFacts")?.getText(site.source)).toBe("deps.seatInventoryFacts");
    }
    const transportComposers = callsOf("composeSessionTransport");
    expect(transportComposers.map((site) => site.rel).sort()).toEqual(["adapters/sqlite-lifecycle-a-composition.ts", "startup.ts"]);
    for (const site of transportComposers) {
      const opts = site.node.arguments?.[1];
      expect(opts && ts.isObjectLiteralExpression(opts) && propertyValue(opts, "seatInventoryFacts")?.getText(site.source))
        .toBe(site.rel === "startup.ts" ? "seatInventoryFacts" : "deps.seatInventoryFacts");
    }
    const orchestrators = constructionsOf("StartupOrchestrator");
    expect(orchestrators.map((site) => site.rel).sort()).toEqual(["adapters/sqlite-lifecycle-a-composition.ts"]);
    for (const site of orchestrators) {
      const opts = optionsOf(site);
      expect(opts && propertyValue(opts, "sessionTransport")?.getText(site.source)).toBe("resolvedSessionTransport");
    }
    const startupComposers = callsOf("composeStartupOrchestrator");
    expect(startupComposers.map((site) => site.rel).sort()).toEqual(["adapters/sqlite-restore-composition.ts", "startup.ts"]);
    for (const site of startupComposers) {
      const opts = site.node.arguments?.[1];
      expect(opts && ts.isObjectLiteralExpression(opts) && propertyValue(opts, "seatInventoryFacts")?.getText(site.source))
        .toBe(site.rel === "startup.ts" ? "seatInventoryFacts" : "deps.seatInventoryFacts");
    }
    const restores = constructionsOf("RestoreOrchestrator");
    expect(restores.map((site) => site.rel)).toEqual(["adapters/sqlite-restore-composition.ts"]);
    const compose = callsOf("composeRestoreOrchestrator");
    expect(compose.map((site) => site.rel)).toEqual(["startup.ts"]);
    const restoreOpts = optionsOf(must(compose[0]));
    expect(restoreOpts && propertyValue(restoreOpts, "seatInventoryFacts")?.getText(must(compose[0]).source)).toBe("seatInventoryFacts");
    const startup = must(files.find((file) => file.rel === "startup.ts")).source.getFullText();
    const server = must(files.find((file) => file.rel === "server.ts")).source.getFullText();
    const read = must(files.find((file) => file.rel === "routes/seat-inventory-of.ts")).source.getFullText();
    expect(startup).toContain("const composedRigRepo = composeRigRepository(db)");
    expect(startup).toContain("const rigRepo = composedRigRepo.repository");
    expect(startup).toMatch(/const seatInventory = new SeatInventoryService\(/);
    expect(startup).toMatch(/\bseatInventory,\s*\n\s*seatWriter/);
    expect(server).toMatch(/c\.set\("seatInventory", deps\.seatInventory\)/);
    expect(read).toMatch(/c\.get\("seatInventory"\)/);
  });

  it("startup.ts builds the adapter once, over the one db and the one registry, and the app deps carry it", () => {
    // seed.ts is the demo-database script: its own connection, one registry built for one binding write, nothing held at module level.
    const builds = constructionsOf("SqliteSessionRecords");
    expect(builds.map((s) => s.rel).sort()).toEqual(["adapters/sqlite-running-name-composition.ts", "seed.ts", "startup.ts"]);
    const policyWriter = must(builds.find((s) => s.rel === "adapters/sqlite-running-name-composition.ts"));
    expect(policyWriter.node.arguments?.map((a) => a.getText(policyWriter.source))).toEqual(["db"]);
    const compositions = constructionsOf("ComposedRigInstantiator");
    expect(compositions.map((site) => site.rel)).toEqual(["adapters/sqlite-running-name-composition.ts"]);
    const options = optionsOf(must(compositions[0]));
    expect(options && propertyValue(options, "restorePolicyWriter")).toBe(policyWriter.node);
    const built = must(builds.find((s) => s.rel === "startup.ts"));
    expect(built.node.arguments?.map((a) => a.getText(built.source))).toEqual(["db", "() => watchdogSlot.observer"]);
    const rigBuilds = constructionsOf("RigRepository").filter((site) => site.rel === "adapters/compose-rig-repository.ts");
    expect(rigBuilds).toHaveLength(1);
    // The edge composer binds the repository to its own records, created over the daemon db.
    const records = must(rigBuilds[0]).node.arguments?.[0];
    expect(records?.getText(must(rigBuilds[0]).source)).toBe("this.#connection");
    const recordBuilds = constructionsOf("SqliteRigRepositoryRecords").filter((site) => site.rel === "adapters/compose-rig-repository.ts");
    expect(recordBuilds).toHaveLength(1);
    expect(must(recordBuilds[0]).node.arguments?.map((a) => a.getText(must(recordBuilds[0]).source))).toEqual(["db"]);
    expect(must(recordBuilds[0]).source.getFullText()).toContain("this.#connection = new SqliteRigRepositoryRecords(db)");
    expect(must(files.find((f) => f.rel === "startup.ts")).source.getFullText()).toContain("const composedRigRepo = composeRigRepository(db)");
    const startup = must(files.find((f) => f.rel === "startup.ts"));
    const findAppDeps = (n: ts.Node): ts.ObjectLiteralExpression | null => {
      if (ts.isVariableDeclaration(n) && n.type?.getText(startup.source) === "AppDeps" && n.initializer && ts.isObjectLiteralExpression(n.initializer)) return n.initializer;
      return ts.forEachChild(n, findAppDeps) ?? null;
    };
    const appDeps = findAppDeps(startup.source);
    expect(appDeps, "positive control: the AppDeps literal was found").not.toBeNull();
    const value = propertyValue(must(appDeps), "sessionRecords");
    expect(value && namesRecords(value, startup.source), "AppDeps.sessionRecords is the built port").toBe(true);
  });
});

describe("the same-connection guards over the port (transitional, until U12d; createApp needs none: the adapter ties its registry to its db and createApp already ties the registry to the rig repository)", () => {
  /** An edge composer that refuses a session port on another connection, with the class's own error text. */
  it.each([
    ["composeRigLifecycleService", "RigLifecycleService"],
    ["composeRigTeardownOrchestrator", "RigTeardownOrchestrator"],
  ])("adapters/sqlite-lifecycle-b-composition.ts: %s refuses a sessionRecords on another connection for %s", (composerName, cls) => {
    const { source } = must(files.find((f) => f.rel === "adapters/sqlite-lifecycle-b-composition.ts"));
    const fn = must(source.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === composerName));
    expect(fn, `positive control: ${composerName} found in adapters/sqlite-lifecycle-b-composition.ts`).toBeDefined();
    const guards = must(fn.body).statements.filter((st): st is ts.IfStatement => ts.isIfStatement(st) && st.expression.getText(source).includes('sessionRecords'));
    expect(guards, `${cls}: one guard over the session port`).toHaveLength(1);
    const g = must(guards[0]);
    expect(g.expression.getText(source)).toBe("deps.sessionRecords && !sqliteConnectionOf(deps.sessionRecords).sharesConnectionWith(deps.db)");
    expect(g.thenStatement.getText(source)).toContain(`${cls}: sessionRecords must share the same db handle`);
    expect(g.thenStatement.getText(source)).toContain("throw new Error");
  });
  it("handover's required session-records guard lives in its adapter factory", () => {
    const { source } = must(files.find((f) => f.rel === "adapters/sqlite-seat-handover-persistence.ts"));
    const text = source.getFullText();
    expect(text).toContain('if (!sqliteConnectionOf(deps.sessionRecords).sharesConnectionWith(db)) throw new Error("SeatHandoverService: sessionRecords must share the same db handle")');
    const handover = must(files.find((f) => f.rel === "domain/seat-handover-service.ts")).source.getFullText();
    expect(handover).toContain("= deps.persistence");
    const composer = must(files.find((f) => f.rel === "adapters/sqlite-seat-services-composition.ts")).source.getFullText();
    expect(composer).toContain("deps.seatHandoverPersistence({ ...deps, rigRepo: rig.repository })");
    expect(composer).toContain("rigRepo: rig.repository, statusService, planner, persistence");
  });
  it("the seat lifecycle's required session-records guard lives in its ports factory (workspaces-pocg.9.25b2)", () => {
    const { source } = must(files.find((f) => f.rel === "adapters/sqlite-seat-lifecycle-ports.ts"));
    expect(source.getFullText()).toContain('if (!sqliteConnectionOf(deps.sessionRecords).sharesConnectionWith(db)) throw new Error("SeatLifecycleService: sessionRecords must share the same db handle")');
    const lifecycle = must(files.find((f) => f.rel === "domain/seat-lifecycle-service.ts")).source.getFullText();
    expect(lifecycle).toContain("deps.store.sessionRecords");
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
