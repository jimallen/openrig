// workspaces-o9o.179 (the o9o.174 follow-up): every daemon test wait that gives up says how long it waited and how loaded the machine
// was, so a timeout in a loaded gate carries its own evidence. The shared waits throw through waitTimedOut (helpers/wait-timeout.ts);
// a test file that keeps its own copy of the loop must throw through it too.
//
// The census is structural, not textual (verify-qa FAIL on the first cut: a text match on "timed out waiting for" missed waits worded
// any other way). It parses every daemon test source and finds each wait's give-up by shape:
//   1. a `throw` inside a loop, under an `if` whose condition reads the clock (`Date.now()`, `performance.now()`);
//   2. a `throw` straight after a loop that sleeps between checks (`setTimeout`, `sleep`) or whose own condition reads the clock;
//   3. a `reject(...)` inside a `setInterval` callback, under an `if` whose condition reads the clock.
// (A WaitBound's `expired()` reads the clock too.)
// A give-up must throw (or reject with) `waitTimedOut(...)`, and (workspaces-o9o.174 part 3) its guard or its loop must ask a WaitBound
// (`bound.expired()`, `bound.attempts(n)`), whose bound scales with the measured load; a raw clock comparison or a fixed count is
// "unscaled". "The bound" is decided by the TypeScript checker over the daemon's test project (tsconfig.test.json): the receiver's type
// must be the WaitBound that helpers/wait-timeout.ts declares, so a foreign object with the same method names, or an alias of one, is
// not the bound (verify-qa, round 2), and its value must be one waitBound() made: a `const` initialised by that call, or a `const`
// alias of one (workspaces-3u9; WaitBound is also nominal, so a hand-made one does not compile). A give-up that rethrows a caught
// value as it is (`throw error`) hands back the failure the wait last saw, an assertion's diff or a command's own error; those are
// listed by name below, so a new one is a decision and not a silent pass.
// Excluded as a class: one-shot setTimeout rejects are not censused. A `setTimeout(() => reject(...))` watchdog has no structure that
// tells it apart from a fake that simulates a slow dependency (hc-seat-terminal-status's "late", plugin-vendor-service's "timeout").
// The real ones known on 2026-11-19 were converted by hand (CoS ruling, verify-qa round 2): ps-summary-stall-red, slow-op-recorder,
// helpers/scenario-surfaces, and a container staging helper's "parent did not end" (retired in workspaces-p584); each sets its timer
// to its bound's scaled `bound.ms`.
// A new one is not caught here.
import { readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { must } from "./helpers/must.js";

// workspaces-8or4: many tests, so not 10 x the file CPU (101.2 s alone, table.md): its default-timeout tests (the cli/tui/ui scans) took 56 s at worst at load ~83 (census.json, 85f6809fd); the three tests that set 300_000 themselves keep it. Two and a half to three times that wall, no stacking on the explicit ones.
vi.setConfig({ testTimeout: 150_000 });

const TEST_DIR = fileURLToPath(new URL(".", import.meta.url));

function testSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : testSources(full);
    return /\.(ts|mts|cts|tsx)$/.test(e.name) ? [full] : [];   // .tsx: the ui tests (workspaces-0w6)
  });
}

function contains(node: ts.Node, match: (n: ts.Node) => boolean): boolean {
  let found = false;
  const visit = (n: ts.Node): void => { if (found) return; if (match(n)) found = true; else ts.forEachChild(n, visit); };
  visit(node);
  return found;
}
const callsNamed = (n: ts.Node, names: readonly string[]): boolean => ts.isCallExpression(n)
  && ((ts.isIdentifier(n.expression) && names.includes(n.expression.text))
    || (ts.isPropertyAccessExpression(n.expression) && names.includes(n.expression.name.text)));
/** Reads the clock: `Date.now()`, `performance.now()`, or a WaitBound's `expired()` (which compares the clock with its deadline). */
const readsClock = (n: ts.Node): boolean => contains(n, (x) => ts.isCallExpression(x) && ts.isPropertyAccessExpression(x.expression)
  && (x.expression.name.text === "now" || x.expression.name.text === "expired"));
/** A call of `expired()` or `attempts()` on a receiver whose type, through the TypeScript checker (not its spelling), is the WaitBound
 *  that helpers/wait-timeout.ts declares (verify-qa round 2: `other.expired()` on a foreign object, or an alias of one, is not the
 *  bound), and whose value waitBound() made (workspaces-3u9). */
/** workspaces-0w6: the helper is this file's sibling helpers/wait-timeout.ts, by its full path (or the rows' in-memory copy of it), so
 *  the tui, ui and cli tests share the one helper: a copy at any other path, even one named helpers/wait-timeout.ts, is not it. */
const HELPER_PATHS = new Set([join(TEST_DIR, "helpers", "wait-timeout.ts").replace(/\\/g, "/"), "/mem/helpers/wait-timeout.ts"]);
const inHelper = (d: ts.Node): boolean => HELPER_PATHS.has(d.getSourceFile().fileName.replace(/\\/g, "/"));
/** Made by waitBound() (workspaces-3u9): a call that resolves, through the checker, to the waitBound declared in helpers/wait-timeout.ts,
 *  or a `const` whose initializer is one (followed through `const` aliases). The type alone is not enough: a hand-made object, a cast,
 *  a parameter, a reassignable `let` or another function's result can carry the type without being one waitBound() made. */
const madeByWaitBound = (checker: ts.TypeChecker) => {
  const callsHelper = (e: ts.CallExpression, name: string): boolean => {
    const d = checker.getResolvedSignature(e)?.declaration;
    return d !== undefined && ts.isFunctionDeclaration(d) && d.name?.text === name && inHelper(d);
  };
  const constDeclaration = (symbol: ts.Symbol): ts.VariableDeclaration | undefined => {
    const d = symbol.valueDeclaration;
    return d !== undefined && ts.isVariableDeclaration(d) && d.initializer !== undefined
      && (ts.getCombinedNodeFlags(d) & ts.NodeFlags.Const) !== 0 ? d : undefined;
  };
  const WRITES = new Set([ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken]);
  /** A property read of the bound, not the target of a write (`b.expired = f`, `b.ms++`, `delete b.ms`). */
  const isRead = (p: ts.PropertyAccessExpression | ts.ElementAccessExpression): boolean => {
    const up = p.parent;
    if (ts.isBinaryExpression(up) && up.left === p && up.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
      && up.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return false;
    if ((ts.isPrefixUnaryExpression(up) || ts.isPostfixUnaryExpression(up)) && WRITES.has(up.operator)) return false;
    return !ts.isDeleteExpression(up);
  };
  /** workspaces-3u9 round 2 (verify-qa): every use of the const reads it. A use is a property read, an argument to waitTimedOut, or the
   *  initializer of a const alias whose own uses pass the same test. Anything else (Object.assign, defineProperty, setPrototypeOf, an
   *  assignment to a property, handing it to any other function) could replace what expired() does on the genuine instance. An exported
   *  const (`export const`, `export { b }`, `export default b`) is never the bound: another module can use it in ways this file does not
   *  show (round 3, verify-qa; CoS ruling: unscaled, full stop, with no program-wide reference scan). */
  const onlyRead = (symbol: ts.Symbol, d: ts.VariableDeclaration, seen: Set<ts.Symbol>): boolean => {
    if (seen.has(symbol)) return true;
    seen.add(symbol);
    if ((ts.getCombinedModifierFlags(d) & ts.ModifierFlags.Export) !== 0) return false;
    let ok = true;
    const allowed = (id: ts.Identifier): boolean => {
      const up = id.parent;
      if ((ts.isPropertyAccessExpression(up) || ts.isElementAccessExpression(up)) && up.expression === id) return isRead(up);
      if (ts.isCallExpression(up) && up.arguments.some((a) => a === id)) return callsHelper(up, "waitTimedOut");
      if (ts.isVariableDeclaration(up) && up.initializer === id) {
        const alias = checker.getSymbolAtLocation(up.name);
        return alias !== undefined && constDeclaration(alias) === up && onlyRead(alias, up, seen);
      }
      return false;
    };
    const visit = (n: ts.Node): void => {
      if (!ok) return;
      if (ts.isExportSpecifier(n) && checker.getExportSpecifierLocalTargetSymbol(n) === symbol) ok = false;
      else if (ts.isIdentifier(n) && n !== d.name && checker.getSymbolAtLocation(n) === symbol && !allowed(n)) ok = false;
      else ts.forEachChild(n, visit);
    };
    visit(d.getSourceFile());
    return ok;
  };
  const made = (e: ts.Expression, seen: Set<ts.Symbol>): boolean => {
    if (ts.isCallExpression(e)) return callsHelper(e, "waitBound");
    if (!ts.isIdentifier(e)) return false;
    const symbol = checker.getSymbolAtLocation(e);
    if (!symbol || seen.has(symbol)) return false;
    seen.add(symbol);
    const d = constDeclaration(symbol);
    return d !== undefined && onlyRead(symbol, d, new Set()) && made(must(d.initializer), seen);
  };
  return (e: ts.Expression): boolean => made(e, new Set());
};
const boundCall = (checker: ts.TypeChecker) => {
  const made = madeByWaitBound(checker);
  return (x: ts.Node): boolean => {
    if (!ts.isCallExpression(x) || !ts.isPropertyAccessExpression(x.expression)) return false;
    if (x.expression.name.text !== "expired" && x.expression.name.text !== "attempts") return false;
    const type = checker.getTypeAtLocation(x.expression.expression);
    const symbol = type.aliasSymbol ?? type.getSymbol();
    return symbol?.getName() === "WaitBound" && (symbol.declarations ?? []).some(inHelper) && made(x.expression.expression);
  };
};
const RELATIONAL = new Set([ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.GreaterThanEqualsToken]);
/** Asks only a WaitBound (workspaces-o9o.174 part 3): the condition calls `bound.expired()` or `bound.attempts(n)` (every such call on
 *  the bound itself, by type), reads no raw clock
 *  (`Date.now()`, `performance.now()`), and every relational comparison in it (`<`, `<=`, `>`, `>=`) has a bound call on one side. A
 *  mixed condition, `bound.expired() || Date.now() > oldEnd` or `i < bound.attempts(9) && i < 400`, is unscaled (verify-qa, round 1). */
const asksBound = (isBoundCall: (x: ts.Node) => boolean) => (n: ts.Node | undefined): boolean => {
  if (!n || !contains(n, isBoundCall)) return false;
  // Every expired()/attempts() in the condition is the bound's: a foreign object's beside it makes the condition unscaled.
  if (contains(n, (x) => ts.isCallExpression(x) && ts.isPropertyAccessExpression(x.expression)
    && (x.expression.name.text === "expired" || x.expression.name.text === "attempts") && !isBoundCall(x))) return false;
  if (contains(n, (x) => ts.isCallExpression(x) && ts.isPropertyAccessExpression(x.expression) && x.expression.name.text === "now")) return false;
  return !contains(n, (x) => ts.isBinaryExpression(x) && RELATIONAL.has(x.operatorToken.kind)
    && !contains(x.left, isBoundCall) && !contains(x.right, isBoundCall));
};
const loopCondition = (loop: ts.IterationStatement): ts.Node | undefined =>
  ts.isForStatement(loop) ? loop.condition : ts.isWhileStatement(loop) || ts.isDoStatement(loop) ? loop.expression : undefined;
const sleeps = (n: ts.Node): boolean => contains(n, (x) => callsNamed(x, ["setTimeout", "sleep"]));
const isLoop = (n: ts.Node): n is ts.IterationStatement => ts.isIterationStatement(n, false);
/** The statement `offset` places from `n` in the statement list holding it (a block, a file, or a switch case: workspaces-0w6). */
const sibling = (n: ts.Statement, offset: number): ts.Statement | undefined => {
  const h = n.parent;
  return ts.isBlock(h) || ts.isSourceFile(h) || ts.isCaseOrDefaultClause(h) ? h.statements[h.statements.indexOf(n) + offset] : undefined;
};

/** Walks up from `n` to the nearest loop (or `stop`) inside the same function; the clock-reading `if` conditions that guarded it on
 *  the way (none: not a clock-guarded give-up). */
function parentOf(n: ts.Node): ts.Node | undefined {
  return ts.isSourceFile(n) ? undefined : n.parent;
}

function clockGuards(n: ts.Node, stop: (p: ts.Node) => boolean): ts.Expression[] {
  const guards: ts.Expression[] = [];
  for (let p = parentOf(n); p; p = parentOf(p)) {
    if (ts.isIfStatement(p) && readsClock(p.expression)) guards.push(p.expression);
    if (stop(p)) return guards;
    if (ts.isFunctionLike(p)) return [];
  }
  return [];
}
const isIntervalCallback = (p: ts.Node): boolean => ts.isFunctionLike(p) && ts.isCallExpression(p.parent) && callsNamed(p.parent, ["setInterval"]);

/** evidenced: throws waitTimedOut with a bound scaled by load; unscaled: throws waitTimedOut but its guard or loop compares the raw
 *  clock or a fixed count instead of asking the bound (part 3); rethrow: hands back a caught failure as it is; bare: any other Error;
 *  fallthrough (workspaces-0w6): a loop whose own condition reads the clock and whose next statement is not a throw, so when the clock
 *  runs out it gives up by falling through to whatever follows (an assertion, a return), with no evidence of how long it waited or
 *  under what load. */
export interface WaitGiveUp { at: string; kind: "evidenced" | "unscaled" | "rethrow" | "bare" | "fallthrough" }

/** The declarations the in-memory rows type-check against: the real WaitBound's shape at helpers/wait-timeout.ts, and globals a row may
 *  use: `bound` (a WaitBound that waitBound() made), `other` (a foreign object with the same method names), `WB` (the WaitBound type). */
const ROW_PRELUDE: Record<string, string> = {
  "/mem/helpers/wait-timeout.ts": "declare class WaitBound { #now: () => number; readonly deadline: number; readonly ms: number; expired(): boolean;"
    + " attempts(n: number): number }\nexport type { WaitBound };\nexport declare function waitBound(ms: number): WaitBound;\n"
    + "export declare function waitTimedOut(lead: string, bound: WaitBound, last?: string): Error;\n",
  // workspaces-0w6: a byte-for-byte copy of the helper at another path; the census must not credit a bound made by its waitBound().
  "/mem/copy/helpers/wait-timeout.ts": "declare class WaitBound { #now: () => number; readonly deadline: number; readonly ms: number; expired(): boolean;"
    + " attempts(n: number): number }\nexport type { WaitBound };\nexport declare function waitBound(ms: number): WaitBound;\n"
    + "export declare function waitTimedOut(lead: string, bound: WaitBound, last?: string): Error;\n",
  "/mem/globals.ts": "declare const waitBound: typeof import(\"./helpers/wait-timeout\").waitBound;\n"
    + "declare const waitTimedOut: typeof import(\"./helpers/wait-timeout\").waitTimedOut;\n"
    + "const bound = waitBound(9);\n"
    + "declare const other: { readonly deadline: number; expired(): boolean; attempts(n: number): number };\n"
    + "type WB = import(\"./helpers/wait-timeout\").WaitBound;\n",
};

/** A program over in-memory row sources (keyed by bare names) plus ROW_PRELUDE, for the scanner's own rows. */
function rowProgram(files: Record<string, string>): { program: ts.Program; names: string[] } {
  const all: Record<string, string> = { ...ROW_PRELUDE };
  for (const [name, text] of Object.entries(files)) all[`/mem/${name}`] = text;
  const options: ts.CompilerOptions = {
    noLib: true, types: [], target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true,
  };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (fileName, target) => (fileName in all ? ts.createSourceFile(fileName, must(all[fileName]), target, true) : undefined);
  host.fileExists = (fileName) => fileName in all;
  host.readFile = (fileName) => all[fileName];
  host.directoryExists = (dir) => Object.keys(all).some((f) => f.startsWith(`${dir.replace(/\/$/, "")}/`));
  host.realpath = (path) => path;
  host.getCurrentDirectory = () => "/mem";
  return { program: ts.createProgram(Object.keys(all), options, host), names: Object.keys(files).map((n) => `/mem/${n}`) };
}

/** A package's test project (the daemon's tsconfig.test.json; tui, ui and cli's test/tsconfig.json), type-checked as the type check
 *  does. */
function testProgram(configPath: string): ts.Program {
  const parsed = ts.parseJsonConfigFileContent(ts.readConfigFile(configPath, (p) => ts.sys.readFile(p)).config, ts.sys, dirname(configPath));
  return ts.createProgram(parsed.fileNames, { ...parsed.options, noEmit: true });
}

/** Every wait give-up in the given files of `program` (or, given sources, of an in-memory program over them), classified by what it
 *  throws and whether it asks a load-scaled WaitBound. Sites are named relative to `root` (the bare row names for in-memory rows). */
export function waitGiveUps(files: Record<string, string>, given?: { program: ts.Program; fileNames: string[]; root: string }): WaitGiveUp[] {
  const { program, names, root } = given
    ? { program: given.program, names: given.fileNames, root: given.root } : { ...rowProgram(files), root: "/mem" };
  const checker = program.getTypeChecker();
  const scaled = asksBound(boundCall(checker));
  return names.flatMap((fileName) => {
    const src = program.getSourceFile(fileName);
    if (!src) throw new Error(`not in the program: ${fileName}`);
    const file = relative(root, fileName);
    const out: WaitGiveUp[] = [];
    const record = (site: ts.Node, error: ts.Expression | undefined, scaled: boolean): void => {
      const kind = error && ts.isCallExpression(error) && ts.isIdentifier(error.expression) && error.expression.text === "waitTimedOut"
        ? (scaled ? "evidenced" : "unscaled") : error && ts.isIdentifier(error) ? "rethrow" : "bare";
      out.push({ at: `${file}:${String(src.getLineAndCharacterOfPosition(site.getStart(src)).line + 1)}`, kind });
    };
    const visit = (n: ts.Node): void => {
      const condition = isLoop(n) ? loopCondition(n) : undefined;   // `for (;;)` has none
      if (isLoop(n) && condition && readsClock(condition)) {
        const after = sibling(n, 1);
        if (!(after && ts.isThrowStatement(after))) {
          out.push({ at: `${file}:${String(src.getLineAndCharacterOfPosition(n.getStart(src)).line + 1)}`, kind: "fallthrough" });
        }
      }
      if (ts.isThrowStatement(n)) {
        const before = sibling(n, -1);
        const guards = clockGuards(n, isLoop);
        if (guards.length > 0) record(n, n.expression, guards.every(scaled));
        else if (before && isLoop(before) && (sleeps(before) || readsClock(before))) record(n, n.expression, scaled(loopCondition(before)));
      } else if (callsNamed(n, ["reject"])) {
        const guards = clockGuards(n, isIntervalCallback);
        if (guards.length > 0) record(n, (n as ts.CallExpression).arguments[0], guards.every(scaled));
      }
      ts.forEachChild(n, visit);
    };
    visit(src);
    return out;
  });
}

/** workspaces-c2q (0w6's surviving mutant M12; verify-qa's FAILs at 91f69ac85 and e6c0a3a82; the CoS's ruling): a call to a wait
 *  whose caught error is not reported, so a later assertion fails without saying how long the wait waited or under what load.
 *  This is a SYNTACTIC GUARD against ordinary test code, not a data-flow proof. Every `.catch()` on a wait and every `catch` of a
 *  `try` that calls one is a finding unless all of these hold for its error binding:
 *   - it is a plain name (not destructured, not missing; a handler passed by name is not followed);
 *   - the name itself, not an expression built from it, is a direct operand of a sink: `throw e`, `return e`, or an argument of an
 *     assertion (`expect(...)`, `assert...`) or of a log or report call (`console.*`, `process.std*.write`, a function or method
 *     named log* or report*). `String(e)`, `` `${e}` ``, `new Error(.., { cause: e })` and any other call or expression around it
 *     do not count;
 *   - in a `.catch()` handler, `return e` counts only when the `.catch()` result (awaited or not) is itself reported: thrown,
 *     returned, a direct argument of an assertion or log call, or stored in a plain-named `const`/`let` that meets these same rules
 *     in its own scope. Discarded, voided, copied, destructured, assigned to an existing name or tested in a condition, it does
 *     not count (workspaces-axq);
 *   - the sink is in the catch's own function body: the handler's body or the catch block, not a nested function or closure;
 *   - the binding is never written anywhere in that body: by an assignment, `++`/`--`, a destructuring assignment pattern at any
 *     depth (`[e] = ..`, `({ e } = ..)`, `({ a: e } = ..)`, `[...e] = ..`) or a for-in/for-of head (workspaces-axq).
 *  "A wait" is a call that resolves, through the checker, to a function whose own body calls the helper's waitTimedOut; a wait
 *  reached through a further call is not seen. Returns the sites and, as the positive control, how many wait calls were seen. */
export function swallowedWaits(files: Record<string, string>, given?: { program: ts.Program; fileNames: string[]; root: string }):
  { swallowed: string[]; waitCalls: number } {
  const { program, names, root } = given
    ? { program: given.program, names: given.fileNames, root: given.root } : { ...rowProgram(files), root: "/mem" };
  const checker = program.getTypeChecker();
  const isHelperCall = (x: ts.Node): boolean => {
    if (!ts.isCallExpression(x)) return false;
    const d = checker.getResolvedSignature(x)?.declaration;
    return d !== undefined && ts.isFunctionDeclaration(d) && d.name?.text === "waitTimedOut" && inHelper(d);
  };
  const isWait = (x: ts.Node): boolean => {
    if (!ts.isCallExpression(x) || isHelperCall(x)) return false;
    const d = checker.getResolvedSignature(x)?.declaration;
    return d !== undefined && ts.isFunctionLike(d) && "body" in d && d.body !== undefined && contains(d.body, isHelperCall);
  };
  /** Contains a wait call, not counting ones inside a nested function (a callback the block only defines). */
  const callsWait = (n: ts.Node): boolean => {
    const state = { found: false };
    const visit = (x: ts.Node): void => { if (state.found || ts.isFunctionLike(x)) return; if (isWait(x)) state.found = true; else ts.forEachChild(x, visit); };
    ts.forEachChild(n, visit);
    return state.found || isWait(n);
  };
  /** An assertion (`expect(...)`, `expect(...).toBe(...)`, `assert...`) or a log or report call (`console.*`, `process.std*.write`,
   *  a function or method named log* or report*). */
  const isSinkCall = (c: ts.CallExpression): boolean => {
    let callee: ts.Expression = c.expression;
    const names: string[] = [];
    for (;;) {
      if (ts.isPropertyAccessExpression(callee)) { names.push(callee.name.text); callee = callee.expression; }
      else if (ts.isCallExpression(callee)) callee = callee.expression;
      else break;
    }
    const root = ts.isIdentifier(callee) ? callee.text : "";
    const last = names[0] ?? root;
    return ["expect", "assert", "console"].includes(root) || (root === "process" && last === "write") || /^(log|report)/i.test(last);
  };
  const isAssignment = (p: ts.Node): p is ts.BinaryExpression => ts.isBinaryExpression(p)
    && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
  /** `x` is written: the operand of `++`/`--`, or an assignment target, however deep in a destructuring pattern (`x = ..`,
   *  `x += ..`, `[x] = ..`, `[[x]] = ..`, `[x = 1] = ..`, `[...x] = ..`, `({ x } = ..)`, `({ a: x } = ..)`, `({ ...x } = ..)`) or in a
   *  for-in/for-of head (`for (x of ..)`, `for ([x] of ..)`). Climbs only through the positions a target can hold, so `[y] = [x]`,
   *  `({ a: y } = { a: x })` and `a[x] = ..` read `x` and do not write it (workspaces-axq). */
  const isWrite = (x: ts.Identifier): boolean => {
    if ((ts.isPrefixUnaryExpression(x.parent) || ts.isPostfixUnaryExpression(x.parent))
      && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(x.parent.operator)) return true;
    for (let n: ts.Node = x; ;) {
      const p = n.parent;
      if (isAssignment(p) && p.left === n) return true;
      if ((ts.isForOfStatement(p) || ts.isForInStatement(p)) && p.initializer === n) return true;
      const climbs = ts.isParenthesizedExpression(p) || ts.isArrayLiteralExpression(p) || ts.isObjectLiteralExpression(p)
        || ts.isSpreadElement(p) || ts.isSpreadAssignment(p)
        || (ts.isShorthandPropertyAssignment(p) && p.name === n) || (ts.isPropertyAssignment(p) && p.initializer === n);
      if (!climbs) return false;
      n = p;
    }
  };
  /** The innermost function body (or the file) that holds `n`: where a binding declared at `n` is read. */
  const scopeOf = (n: ts.Node): ts.Node => {
    for (let s = n.parent; ; s = s.parent) {
      if (ts.isSourceFile(s)) return s;
      if (ts.isFunctionLike(s) && "body" in s && s.body !== undefined) return s.body;
    }
  };
  /** The value of `.catch()` call `c` (awaited or not) is itself reported: thrown, returned, a direct argument of an assertion or of
   *  a log or report call, or stored in a plain-named `const`/`let` that `handled` passes in its own scope (workspaces-axq). Any other
   *  use, a discarded or voided one included, is not. */
  const resultReported = (c: ts.CallExpression): boolean => {
    let e: ts.Node = c;
    while (ts.isParenthesizedExpression(e.parent) || ts.isAwaitExpression(e.parent)) e = e.parent;
    const p = e.parent;
    if (ts.isThrowStatement(p) || ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === e)) return true;
    if (ts.isCallExpression(p) && p.arguments.some((a) => a === e)) return isSinkCall(p);
    if (ts.isVariableDeclaration(p) && p.initializer === e) return handled(p.name, scopeOf(p));
    return false;
  };
  /** `x`, a read of the error binding, is itself the operand of a sink. `handlerOf` is the `.catch()` call whose handler holds it. */
  const isSink = (x: ts.Identifier, handlerOf: ts.CallExpression | undefined): boolean => {
    const p = x.parent;
    if (ts.isThrowStatement(p)) return true;
    if (ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === x)) return !handlerOf || resultReported(handlerOf);
    return ts.isCallExpression(p) && p.arguments.some((a) => a === x) && isSinkCall(p);
  };
  /** The caught error, bound to `name` (a handler parameter or a catch variable), is reported in `body` (see swallowedWaits). */
  const handled = (name: ts.BindingName | undefined, body: ts.Node, handlerOf?: ts.CallExpression): boolean => {
    if (name === undefined || !ts.isIdentifier(name)) return false;
    const symbol = checker.getSymbolAtLocation(name);
    // A shorthand property (`{ e }`) names the property's symbol; its value symbol is the binding's (workspaces-axq).
    const refs = (x: ts.Node): boolean => ts.isIdentifier(x) && x !== name && (checker.getSymbolAtLocation(x) === symbol
      || (ts.isShorthandPropertyAssignment(x.parent) && x.parent.name === x && checker.getShorthandAssignmentValueSymbol(x.parent) === symbol));
    if (contains(body, (x) => refs(x) && isWrite(x as ts.Identifier))) return false;   // any write, nested functions included
    let sunk = false;
    const visit = (x: ts.Node): void => {
      if (sunk || ts.isFunctionLike(x)) return;   // a nested function or closure does not count
      if (refs(x) && isSink(x as ts.Identifier, handlerOf)) sunk = true;
      else ts.forEachChild(x, visit);
    };
    visit(body);
    return sunk;
  };
  let waitCalls = 0;
  const swallowed = names.flatMap((fileName) => {
    const src = program.getSourceFile(fileName);
    if (!src) throw new Error(`not in the program: ${fileName}`);
    const file = relative(root, fileName);
    const out: string[] = [];
    const site = (n: ts.Node): string => `${file}:${String(src.getLineAndCharacterOfPosition(n.getStart(src)).line + 1)}`;
    const visit = (n: ts.Node): void => {
      if (isWait(n)) waitCalls++;
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "catch"
        && callsWait(n.expression.expression)) {
        const h = n.arguments[0];
        const fn = h && (ts.isArrowFunction(h) || ts.isFunctionExpression(h)) ? h : undefined;
        // A handler that is not written inline (a named function) cannot be followed here: counted, fail closed.
        if (!(fn && handled(fn.parameters[0]?.name, fn.body, n))) out.push(site(n.expression.name));
      }
      if (ts.isTryStatement(n) && n.catchClause && callsWait(n.tryBlock)
        && !handled(n.catchClause.variableDeclaration?.name, n.catchClause.block)) out.push(site(n.catchClause));
      ts.forEachChild(n, visit);
    };
    visit(src);
    return out;
  });
  return { swallowed, waitCalls };
}

const at = (rows: WaitGiveUp[], kind: WaitGiveUp["kind"]): string[] => rows.filter((r) => r.kind === kind).map((r) => r.at);
const fileCounts = (sites: string[]): Record<string, number> =>
  sites.reduce<Record<string, number>>((acc, site) => { const f = site.replace(/:\d+$/, ""); acc[f] = (acc[f] ?? 0) + 1; return acc; }, {});
type DwellKind = "observation window" | "busy-loop" | "clock alignment" | "grace period";
/**
 * workspaces-ktm (CoS ruling, option A): the daemon's loops that read the clock and do not throw are DWELLS, deliberate time boxes
 * whose duration IS the behaviour under test, never a wait that gives up (a loop that waits for a condition and then asserts it is a
 * give-up, whatever its duration, and throws waitTimedOut). Per file, with its kind and why. Exact: a new fall-through anywhere, or
 * a dwell converted without leaving this list, fails the daemon census row.
 */
const DAEMON_DWELLS: Record<string, { count: number; kind: DwellKind | DwellKind[]; why: string }> = {
  "claude-native-wiring.test.ts": { count: 1, kind: "observation window", why: "probeFor: 400 ms of writes inside the writer's grace must all succeed" },
  "daemon-entrypoint-hermetic-env.test.ts": { count: 1, kind: "observation window", why: "observeFor: watches 20 s for a connection to a core the daemon may not reach; the caller asserts none happened" },
  "event-loop-block-record.test.ts": { count: 1, kind: "busy-loop", why: "blocks the event loop on purpose: what is recorded of a real block is what is tested" },
  "event-loop-monitor.test.ts": { count: 1, kind: "busy-loop", why: "blocks the event loop for 200 ms on purpose, so the monitor's histogram has a delay to record" },
  "events-route.test.ts": { count: 1, kind: "observation window", why: "collectSSEEvents: every event within the window, so a test can assert exactly what arrived (no duplicate across the replay boundary)" },
  "harness/tmux-exec-load.ts": { count: 1, kind: "observation window", why: "the load harness's latency probe: records null when activity is not reported within 15 s; a measurement, not an assertion" },
  "helpers/orphan-reaper.ts": { count: 2, kind: "grace period", why: "waitNotSame and waitNotSameSync: after TERM (then KILL) wait up to the grace for the process to go; survivors are returned and escalated" },
  "orphan-reaper.test.ts": { count: 2, kind: "clock alignment", why: "starts inside one second (Date.now() % 1000 <= 150), so only the ancestor rule can protect the process" },
  "packages-routes.test.ts": { count: 1, kind: "observation window", why: "a 500 ms SSE window in which rig.created must arrive and package.validated must NOT" },
  "runner-pane-guard.real.test.ts": { count: 1, kind: "observation window", why: "observe: the set of pane states seen over a window; callers assert what was and was not seen" },
  "seat-attention-reconciler.test.ts": { count: 1, kind: "clock alignment", why: "waits until the clock has passed the registration's own millisecond, which the inventory ignores" },
  "seat-hc-status.real.test.ts": { count: 1, kind: "observation window", why: "samples the seat's status through a fixed window to assert it stays working with an unmoving status_ms" },
  "session-transport.test.ts": { count: 2, kind: "busy-loop", why: "a controlled CPU cost inside the fake capture, so the idle wait's own timeout is what is under test" },
  "transcript-capture-native.test.ts": { count: 1, kind: "observation window", why: "asserts health stays live and fresh on every poll across a 25 s window of variable 4.2 s captures" },
};

describe("workspaces-o9o.179: no daemon test wait gives up without its evidence", () => {
  it("the scanner finds each give-up shape and tells a scaled waitTimedOut, an unscaled one, a rethrow and a bare Error apart (its own controls)", () => {
    const rows = waitGiveUps({
      "clock.ts": "async function w() { const end = Date.now() + 9; for (;;) { if (ok()) return; if (Date.now() > end) throw new Error(`x`); await nap(); } }",
      "evidenced.ts": "async function w() { const bound = waitBound(9); for (;;) { if (bound.expired()) throw waitTimedOut(`x`, bound); await nap(); } }",
      "unscaled.ts": "async function w() { const end = Date.now() + 9; for (;;) { if (Date.now() > end) throw waitTimedOut(`x`, b); await nap(); } }",
      "counted-scaled.ts": "async function w() {\n  for (let i = 0; i < bound.attempts(9); i++) { await sleep(5); }\n  throw waitTimedOut('x', bound);\n}",
      "counted-fixed.ts": "async function w() {\n  for (let i = 0; i < 9; i++) { await sleep(5); }\n  throw waitTimedOut('x', bound);\n}",
      "interval-scaled.ts": "new Promise((resolve, reject) => { setInterval(() => { if (bound.expired()) reject(waitTimedOut('x', bound)); }, 5); });",
      "mixed.ts": "async function w() { for (;;) { if (bound.expired() || Date.now() > oldEnd) throw waitTimedOut('x', bound); await nap(); } }",
      "mixed-count.ts": "async function w() {\n  for (let i = 0; i < bound.attempts(9) && i < 400; i++) { await sleep(5); }\n  throw waitTimedOut('x', bound);\n}",
      "exit-or-bound.ts": "async function w() { for (;;) { if (gone !== null || bound.expired()) throw waitTimedOut('x', bound); await nap(); } }",
      "clock-call.ts": "async function w() { for (;;) { if (bound.expired() || overdue(Date.now())) throw waitTimedOut('x', bound); await nap(); } }",
      "flag-loop.ts": "async function w() {\n  while (!done) { await sleep(5); }\n  throw waitTimedOut('x', bound);\n}",
      "foreign.ts": "async function w() { for (;;) { if (bound.expired() || other.expired()) throw waitTimedOut('x', bound); await nap(); } }",
      "foreign-only.ts": "async function w() { for (;;) { if (other.expired()) throw waitTimedOut('x', bound); await nap(); } }",
      "foreign-alias.ts": "async function w() { const b2 = other; for (;;) { if (b2.expired()) throw waitTimedOut('x', bound); await nap(); } }",
      "foreign-count.ts": "async function w() {\n  for (let i = 0; i < other.attempts(9); i++) { await sleep(5); }\n  throw waitTimedOut('x', bound);\n}",
      "lookalike.ts": "interface WaitBound { expired(): boolean }\ndeclare const fake: WaitBound;\nasync function w() { for (;;) { if (fake.expired()) throw waitTimedOut('x', bound); await nap(); } }",
      "bound-alias.ts": "async function w() { const b3 = bound; for (;;) { if (b3.expired()) throw waitTimedOut('x', b3); await nap(); } }",
      // workspaces-3u9: the bound's type is not enough; the receiver must come from a waitBound() call, through const aliases only.
      "typed-fake.ts": "declare const typed: WB;\nasync function w() { for (;;) { if (typed.expired()) throw waitTimedOut('x', typed); await nap(); } }",
      "cast-fake.ts": "const cast = {} as WB;\nasync function w() { for (;;) { if (cast.expired()) throw waitTimedOut('x', cast); await nap(); } }",
      "let-bound.ts": "async function w() { let b4 = waitBound(9); b4 = other as WB; for (;;) { if (b4.expired()) throw waitTimedOut('x', b4); await nap(); } }",
      "param-bound.ts": "async function w(b5: WB) { for (;;) { if (b5.expired()) throw waitTimedOut('x', b5); await nap(); } }",
      "foreign-maker.ts": "declare function makeBound(ms: number): WB;\nasync function w() { const b6 = makeBound(9); for (;;) { if (b6.expired()) throw waitTimedOut('x', b6); await nap(); } }",
      "fake-alias.ts": "declare const typed2: WB;\nasync function w() { const b7 = typed2; for (;;) { if (b7.expired()) throw waitTimedOut('x', b7); await nap(); } }",
      "cycle.ts": "async function w() { const c1: WB = c2; const c2: WB = c1; for (;;) { if (c1.expired()) throw waitTimedOut('x', c1); await nap(); } }",
      // workspaces-3u9 round 2 (verify-qa): a waitBound() const counts only while every use of it reads it. Anything else can replace
      // what expired() does on the genuine instance, with no cast.
      "shadowed.ts": "async function w() { const b8 = waitBound(9); Object.assign(b8, { expired: () => Date.now() > 5 }); for (;;) { if (b8.expired()) throw waitTimedOut('x', b8); await nap(); } }",
      "assigned.ts": "async function w() { const b9 = waitBound(9); b9.expired = () => true; for (;;) { if (b9.expired()) throw waitTimedOut('x', b9); await nap(); } }",
      "defined.ts": "async function w() { const b10 = waitBound(9); Object.defineProperty(b10, 'expired', { value: () => true }); for (;;) { if (b10.expired()) throw waitTimedOut('x', b10); await nap(); } }",
      "proto.ts": "async function w() { const b11 = waitBound(9); Object.setPrototypeOf(b11, { expired: () => true }); for (;;) { if (b11.expired()) throw waitTimedOut('x', b11); await nap(); } }",
      "handed.ts": "async function w() { const b12 = waitBound(9); tamper(b12); for (;;) { if (b12.expired()) throw waitTimedOut('x', b12); await nap(); } }",
      "alias-shadowed.ts": "async function w() { const b13 = waitBound(9); const b14 = b13; Object.assign(b14, { expired: () => true }); for (;;) { if (b13.expired()) throw waitTimedOut('x', b13); await nap(); } }",
      "deleted.ts": "async function w() { const b17 = waitBound(9); delete b17.expired; for (;;) { if (b17.expired()) throw waitTimedOut('x', b17); await nap(); } }",
      "bumped.ts": "async function w() { const b18 = waitBound(9); b18.ms++; for (;;) { if (b18.expired()) throw waitTimedOut('x', b18); await nap(); } }",
      "element-write.ts": "async function w() { const b19 = waitBound(9); b19['expired'] = () => true; for (;;) { if (b19.expired()) throw waitTimedOut('x', b19); await nap(); } }",
      // workspaces-3u9 round 3 (verify-qa, CoS ruling): an exported waitBound() const, or an exported alias of one, is never the bound;
      // another module can use it in ways this file does not show. verify-qa's two-file case, verbatim:
      "exported-bound.ts": "export const b20 = waitBound(9);\nasync function w() {\n  for (;;) {\n    if (b20.expired()) throw waitTimedOut(\"x\", b20);\n    await nap();\n  }\n}",
      "exported-bound-mutator.ts": "import { b20 } from \"./exported-bound\";\nObject.assign(b20, { expired: () => true });",
      "exported-alias.ts": "const b21 = waitBound(9);\nexport const b22 = b21;\nasync function w() { for (;;) { if (b21.expired()) throw waitTimedOut('x', b21); await nap(); } }",
      "export-list.ts": "const b23 = waitBound(9);\nexport { b23 };\nasync function w() { for (;;) { if (b23.expired()) throw waitTimedOut('x', b23); await nap(); } }",
      "export-default.ts": "const b24 = waitBound(9);\nexport default b24;\nasync function w() { for (;;) { if (b24.expired()) throw waitTimedOut('x', b24); await nap(); } }",
      "reads.ts": "async function w() { const b15 = waitBound(9); setTimeout(nap, b15.ms); const b16 = b15; for (;;) { if (b16.expired()) throw waitTimedOut(`x ${b15.deadline}`, b15); await nap(); } }",
      "nested.ts": "async function w() { for (;;) { if (Date.now() > end) { if (bound.expired()) throw waitTimedOut('x', bound); } await nap(); } }",
      "counted.ts": "async function w() {\n  for (let i = 0; i < 9; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 5)); }\n  throw new Error('x');\n}",
      "clock-loop.ts": "async function w() { while (Date.now() < end) { if (ok()) return; } throw new Error('x'); }",
      "interval.ts": "new Promise((resolve, reject) => { const iv = setInterval(() => { if (ok()) resolve(); else if (Date.now() - s > 9) reject(new Error('x')); }, 5); });",
      "rethrow.ts": "async function w() { for (;;) { try { a(); return; } catch (error) { if (Date.now() > end) throw error; } await nap(); } }",
      // Not give-ups: a retry with no clock and no sleep; a failure the loop meets before its deadline; a reject outside an interval.
      "retry.ts": "async function w() { for (let i = 0; i < 3; i++) { if (await probe()) return; }\nthrow new Error('x'); }",
      "failure.ts": "async function w() { for (;;) { if (bad()) throw new Error('x'); if (Date.now() > end) return; await nap(); } }",
      "oneshot.ts": "new Promise((_, reject) => setTimeout(() => { if (Date.now() > 0) reject(new Error('late')); }, 9));",
      // workspaces-0w6: a loop that reads the clock in its own condition and then falls through instead of throwing.
      "fallthrough.ts": "async function w() {\n  const end = Date.now() + 9;\n  while (!ok() && Date.now() < end) await nap();\n  expect(ok()).toBe(true);\n}",
      "fallthrough-bound.ts": "async function w() {\n  while (!ok() && !bound.expired()) await nap();\n  return ok();\n}",
      "fallthrough-last.ts": "async function w() {\n  for (let t = Date.now(); Date.now() - t < 9;) await nap();\n}",
      "case-throw.ts": "async function w(k: number) {\n  switch (k) { case 1: while (Date.now() < end) await nap(); throw new Error('x'); }\n}",
      "fallthrough-case.ts": "async function w(k: number) {\n  switch (k) { case 1: while (Date.now() < end) await nap(); break; }\n}",
      "copied.ts": "import { waitBound, waitTimedOut } from \"./copy/helpers/wait-timeout\";\nasync function w() { const b25 = waitBound(9); for (;;) { if (b25.expired()) throw waitTimedOut('x', b25); await nap(); } }",
    });
    expect(rows).toEqual([
      { at: "clock.ts:1", kind: "bare" },
      { at: "evidenced.ts:1", kind: "evidenced" },
      { at: "unscaled.ts:1", kind: "unscaled" },
      { at: "counted-scaled.ts:3", kind: "evidenced" },
      { at: "counted-fixed.ts:3", kind: "unscaled" },
      { at: "interval-scaled.ts:1", kind: "evidenced" },
      { at: "mixed.ts:1", kind: "unscaled" },
      { at: "mixed-count.ts:3", kind: "unscaled" },
      { at: "exit-or-bound.ts:1", kind: "evidenced" },
      { at: "clock-call.ts:1", kind: "unscaled" },   // a raw clock read outside any comparison
      { at: "flag-loop.ts:3", kind: "unscaled" },    // a sleeping loop whose condition asks no bound at all
      { at: "foreign.ts:1", kind: "unscaled" },        // a foreign object's expired() beside the bound's (verify-qa round 2)
      { at: "foreign-only.ts:1", kind: "unscaled" },   // the method names alone are not the bound
      { at: "foreign-alias.ts:1", kind: "unscaled" },  // an alias of a foreign object stays foreign: the checker follows it
      { at: "foreign-count.ts:3", kind: "unscaled" },
      { at: "lookalike.ts:3", kind: "unscaled" },      // a type named WaitBound declared anywhere else is not the bound
      { at: "bound-alias.ts:1", kind: "evidenced" },   // an alias of the bound is the bound
      { at: "typed-fake.ts:2", kind: "unscaled" },     // typed WaitBound but never made by waitBound() (workspaces-3u9)
      { at: "cast-fake.ts:2", kind: "unscaled" },      // a cast to WaitBound is not a waitBound()
      { at: "let-bound.ts:1", kind: "unscaled" },      // a reassignable binding can stop being the bound it was made as
      { at: "param-bound.ts:1", kind: "unscaled" },    // a parameter's caller is not seen: make the bound where the wait is
      { at: "foreign-maker.ts:2", kind: "unscaled" },  // another function returning WaitBound is not waitBound()
      { at: "fake-alias.ts:2", kind: "unscaled" },     // an alias of a fake stays a fake
      { at: "cycle.ts:1", kind: "unscaled" },          // const aliases of each other: no waitBound() at the end, and the walk ends
      { at: "shadowed.ts:1", kind: "unscaled" },       // Object.assign over a genuine instance's expired() (verify-qa, 3u9 round 2)
      { at: "assigned.ts:1", kind: "unscaled" },       // an assignment to one of its properties
      { at: "defined.ts:1", kind: "unscaled" },        // Object.defineProperty
      { at: "proto.ts:1", kind: "unscaled" },          // any other use: the census cannot see what tamper() or setPrototypeOf does
      { at: "handed.ts:1", kind: "unscaled" },
      { at: "alias-shadowed.ts:1", kind: "unscaled" }, // tampered through an alias, asked through the original
      { at: "deleted.ts:1", kind: "unscaled" },
      { at: "bumped.ts:1", kind: "unscaled" },
      { at: "element-write.ts:1", kind: "unscaled" },
      { at: "exported-bound.ts:4", kind: "unscaled" },     // an exported waitBound() const (verify-qa, 3u9 round 3)
      { at: "exported-alias.ts:3", kind: "unscaled" },     // an exported alias of one
      { at: "export-list.ts:3", kind: "unscaled" },        // exported by an export list (its name resolves to the export, not the const)
      { at: "export-default.ts:3", kind: "unscaled" },
      { at: "reads.ts:1", kind: "evidenced" },         // reads, an alias and waitTimedOut are uses that leave it the bound
      { at: "nested.ts:1", kind: "unscaled" },       // every clock guard on the path must be the bound, not just the innermost
      { at: "counted.ts:3", kind: "bare" },
      { at: "clock-loop.ts:1", kind: "bare" },
      { at: "interval.ts:1", kind: "bare" },
      { at: "rethrow.ts:1", kind: "rethrow" },
      { at: "fallthrough.ts:3", kind: "fallthrough" },
      { at: "fallthrough-bound.ts:2", kind: "fallthrough" },   // asking the bound does not help: the give-up must throw its evidence
      { at: "fallthrough-last.ts:2", kind: "fallthrough" },    // nothing after the loop at all
      { at: "case-throw.ts:2", kind: "bare" },   // a throw after the loop inside a case: not a fall-through
      { at: "fallthrough-case.ts:2", kind: "fallthrough" },
      { at: "copied.ts:2", kind: "unscaled" },   // a copy of the helper at another path is not the helper: its bound is not credited (0w6)
    ]);
  });

  // Each row is a wait the first, textual census passed (verify-qa's five), in the shape it had at d9ed29975.
  it.each([
    ["retrying wait (\"timed out after\")", "async function w() { const end = Date.now() + ms;\n  for (;;) {\n    try { return await probe(); } catch (e) { last = e; }\n    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for: ${what}`);\n    await new Promise((r) => setTimeout(r, 200));\n  }\n}", 4],
    ["stub-runner-clock (\"sidecar not ready within\")", "async function w() { const deadline = Date.now() + timeoutMs;\n  while (true) {\n    if (existsSync(p)) return;\n    if (Date.now() > deadline) throw new Error(`sidecar not ready within ${timeoutMs}ms: ${p}`);\n    await new Promise((r) => setTimeout(r, 25));\n  }\n}", 4],
    ["stub-runner-restore-e2e (\"condition not met within\")", "async function w() { const deadline = Date.now() + timeoutMs;\n  while (true) {\n    if (cond()) return;\n    if (Date.now() > deadline) throw new Error(`condition not met within ${timeoutMs}ms`);\n    await new Promise((r) => setTimeout(r, 25));\n  }\n}", 4],
    ["stub-runner-compaction-e2e (\"file not produced within\")", "async function w() { const deadline = Date.now() + timeoutMs;\n  while (true) {\n    if (existsSync(p)) return;\n    if (Date.now() > deadline) throw new Error(`file not produced within ${timeoutMs}ms: ${p}`);\n    await new Promise((r) => setTimeout(r, 25));\n  }\n}", 4],
    ["claude-interactive-isolation (throw Error without new)", "async function until(f:()=>boolean){for(let i=0;i<240;i++){if(f())return;await new Promise(r=>setTimeout(r,25));}throw Error('private pane did not produce receipt');}", 1],
  ])("the census catches a wait the textual census missed: %s", (_name, source, line) => {
    expect(waitGiveUps({ "site.ts": source })).toEqual([{ at: `site.ts:${String(line)}`, kind: "bare" }]);
  });

  // workspaces-3u9: verify-qa's attempt-3 repro (o9o174-part3-attempt3-e100c037/fake-wait-bound-repro.ts), byte for byte below its
  // header comment, placed where verify-qa placed it. A hand-made WaitBound whose expired() reads a fixed deadline: it must not compile
  // (WaitBound is nominal, made only by waitBound()), and the census must not credit it even where type errors are tolerated (the daemon
  // test type check is a ratchet, not a gate on zero).
  it("a hand-made WaitBound does not compile, and the census credits neither it nor a genuine one with expired() shadowed (verify-qa)", () => {
    const fakePath = join(TEST_DIR, "__review-fake-wait-bound.ts");
    const fakeSource = [
      'import { waitTimedOut, type WaitBound } from "./helpers/wait-timeout.js";',
      "",
      "const oldDeadline = Date.now() + 1_000;",
      "const fake: WaitBound = {",
      "  startedAt: Date.now(),",
      "  baseMs: 1_000,",
      "  ms: 1_000,",
      "  scale: 1,",
      "  reading: { load1: 0, cores: 20 },",
      "  deadline: oldDeadline,",
      "  expired: () => Date.now() > oldDeadline,",
      "  attempts: (n) => n,",
      "  ceiling: oldDeadline,",
      "  observe: () => undefined,",
      "  changes: () => 0,",
      "  lastChangeAt: () => 0,",
      "  rule: () => \"clamp\",",
      "};",
      "",
      "async function waitForFakeWaitBound(): Promise<never> {",
      "  for (;;) {",
      '    if (fake.expired()) throw waitTimedOut("fake WaitBound probe", fake);',
      "    await new Promise((resolve) => setTimeout(resolve, 5));",
      "  }",
      "}",
      "void waitForFakeWaitBound;",
      "",
    ].join("\n");
    const configPath = join(TEST_DIR, "..", "tsconfig.test.json");
    const parsed = ts.parseJsonConfigFileContent(ts.readConfigFile(configPath, (p) => ts.sys.readFile(p)).config, ts.sys, join(TEST_DIR, ".."));
    const options = { ...parsed.options, noEmit: true };
    // And nothing outside helpers/wait-timeout.ts can construct one: the class is exported as a type only.
    const constructPath = join(TEST_DIR, "__review-construct-wait-bound.ts");
    const constructSource = 'import { WaitBound } from "./helpers/wait-timeout.js";\n'
      + "export const made = new WaitBound(0, 1_000, { load1: 0, cores: 20 }, () => 0);\n";
    // verify-qa, 3u9 round 2: a genuine instance whose expired() is shadowed with Object.assign. It type-checks (no cast, no any), so
    // only the census and the frozen instance (wait-bound.test.ts) stop it.
    const shadowPath = join(TEST_DIR, "__review-bound-expired-monkeypatch.ts");
    const shadowSource = [
      'import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";',
      "",
      "const oldDeadline = Date.now() + 1_000;",
      "async function waitForShadowedBound(): Promise<never> {",
      "  const bound = waitBound(60_000);",
      "  Object.assign(bound, { expired: () => Date.now() > oldDeadline });",
      "  for (;;) {",
      '    if (bound.expired()) throw waitTimedOut("...", bound);',
      "    await new Promise((resolve) => setTimeout(resolve, 5));",
      "  }",
      "}",
      "void waitForShadowedBound;",
      "",
    ].join("\n");
    const virtual: Record<string, string> = { [fakePath]: fakeSource, [constructPath]: constructSource, [shadowPath]: shadowSource };
    const host = ts.createCompilerHost(options);
    const read = host.getSourceFile.bind(host);
    host.getSourceFile = (fileName, target, ...rest) =>
      (fileName in virtual ? ts.createSourceFile(fileName, must(virtual[fileName]), target, true) : read(fileName, target, ...rest));
    const fileExists = host.fileExists.bind(host);
    host.fileExists = (fileName) => fileName in virtual || fileExists(fileName);
    const program = ts.createProgram([join(TEST_DIR, "helpers", "wait-timeout.ts"), fakePath, constructPath, shadowPath], options, host);
    const errors = (path: string) => program.getSemanticDiagnostics(program.getSourceFile(path)).map((d) => ({
      line: must(d.file).getLineAndCharacterOfPosition(must(d.start)).line + 1, code: d.code,
      message: ts.flattenDiagnosticMessageText(d.messageText, "\n").split("\n")[0],
    }));
    // TS2741 on `const fake: WaitBound`: the private brand, which only a WaitBound that waitBound() made carries, is missing.
    const fakeErrors = errors(fakePath);
    expect(typeof fakeErrors[0]?.message).toBe("string");
    expect(fakeErrors[0]?.message).toContain("Property '#now' is missing");
    expect(fakeErrors).toEqual([{ line: 4, code: 2741, message: fakeErrors[0]?.message }]);
    const constructErrors = errors(constructPath);
    expect(constructErrors).toHaveLength(2);
    expect(constructErrors[0]).toMatchObject({ line: 1, code: 1485 });
    expect(constructErrors[0]?.message).toContain("must be imported using a type-only import");
    expect(constructErrors[1]).toMatchObject({ line: 2, code: 1362 });
    expect(constructErrors[1]?.message).toContain("exported using 'export type'");
    expect(waitGiveUps({}, { program, fileNames: [fakePath], root: TEST_DIR })).toEqual([
      { at: "__review-fake-wait-bound.ts:22", kind: "unscaled" },
    ]);
    expect(errors(shadowPath)).toEqual([]);   // the shadowing type-checks, which is why the census must see it
    expect(waitGiveUps({}, { program, fileNames: [shadowPath], root: TEST_DIR })).toEqual([
      { at: "__review-bound-expired-monkeypatch.ts:8", kind: "unscaled" },
    ]);
  });

  it("every wait in the daemon tests gives up through waitTimedOut", () => {
    const fileNames = testSources(TEST_DIR);
    expect(fileNames.length).toBeGreaterThan(1000);   // the population scanned, so a clean result is not an empty walk
    const program = testProgram(join(TEST_DIR, "..", "tsconfig.test.json"));
    expect(fileNames.filter((f) => !program.getSourceFile(f))).toEqual([]);   // every test source is type-checked, none skipped
    const rows = waitGiveUps({}, { program, fileNames, root: TEST_DIR });
    expect(at(rows, "bare")).toEqual([]);
    expect(at(rows, "unscaled")).toEqual([]);   // part 3: every give-up asks a load-scaled bound, never the raw clock or a fixed count
    expect(at(rows, "evidenced").length).toBeGreaterThanOrEqual(40);   // the give-ups found, so a clean result is not a blind scanner
    // Rethrows hand back the failure the wait last saw (an assertion's diff; the CLI's own error after its retries), kept as it is.
    expect(at(rows, "rethrow").sort()).toEqual(["helpers/eval-rig-session.ts:285", "pi-usage-cost.test.ts:176"]);
    // workspaces-ktm: every wait that gives up throws waitTimedOut; what still falls through is exactly the named dwells, by file and
    // count (per file, so an edit that only moves lines does not break the pin).
    expect(fileCounts(at(rows, "fallthrough"))).toEqual(Object.fromEntries(Object.entries(DAEMON_DWELLS).map(([f, d]) => [f, d.count])));
  }, 300_000);   // type-checks the whole test project once

  // workspaces-0w6: the tui, ui and cli tests flake under load too (tui refresh-activity, ui twin-a11y-scan-cleanup). Their waits share
  // this package's helpers/wait-timeout.ts (imported by path, as tui's tests already import daemon source), and each package's tests are
  // censused over its own test type-check project (packages/<name>/test/tsconfig.json, the one lint gates at zero errors).
  it.each([
    // [package, the fewest test sources it has (so a clean result is not an empty walk), the fewest give-ups found, its rethrows]
    ["tui", 100, 1, [] as string[]],
    ["ui", 200, 1, [] as string[]],
    ["cli", 300, 1, [] as string[]],
  ])("every wait in the %s tests gives up through waitTimedOut", (name, minFiles, minEvidenced, rethrows) => {
    const dir = join(TEST_DIR, "..", "..", name, "test");
    const fileNames = testSources(dir);
    expect(fileNames.length).toBeGreaterThan(minFiles);
    const program = testProgram(join(dir, "tsconfig.json"));
    expect(fileNames.filter((f) => !program.getSourceFile(f))).toEqual([]);
    const rows = waitGiveUps({}, { program, fileNames, root: dir });
    expect(at(rows, "bare")).toEqual([]);
    expect(at(rows, "unscaled")).toEqual([]);
    expect(at(rows, "evidenced").length).toBeGreaterThanOrEqual(minEvidenced);
    expect(at(rows, "rethrow").sort()).toEqual(rethrows);
    expect(at(rows, "fallthrough")).toEqual([]);
  }, 300_000);
});

describe("workspaces-c2q: no test throws a wait's evidence away", () => {
  it("the scanner passes a caught wait error only when the binding itself is thrown, returned, asserted or logged in the catch's own body (its own controls)", () => {
    // Each row a module (export {}), so its until() is its own and not merged with the others' in one global scope.
    const wait = "export {};\nasync function until(ok: () => boolean) { const bound = waitBound(9); while (!ok()) { if (bound.expired()) throw waitTimedOut('x', bound); await nap(); } }\n";
    const r = swallowedWaits({
      // Findings.
      "catch-empty.ts": wait + "async function t() { await until(() => true).catch(() => {}); }",
      "catch-unread.ts": wait + "async function t() { await until(() => true).catch((error) => { log('gave up'); }); }",
      "try-empty.ts": wait + "async function t() {\n  try { await until(() => true); } catch { }\n}",
      "try-unread.ts": wait + "async function t() {\n  try { await until(() => true); } catch (e) { }\n}",
      "try-flag.ts": wait + "async function t() { try { await until(() => true); } catch { gaveUp = true; } }",
      "catch-decision.ts": wait + "async function t() { const done = await until(() => true).catch(() => false); }",
      "catch-void.ts": wait + "function t() { void until(() => true).catch(() => {}); }",
      "catch-read.ts": wait + "async function t() { let w = ''; await until(() => true).catch((error) => { w = String(error); }); }",
      "try-read.ts": wait + "async function t() { try { await until(() => true); } catch (e) { last = e; } }",
      "catch-destructure.ts": wait + "async function t() { await until(() => true).catch(({ message }) => { throw new Error(message); }); }",
      "try-destructure.ts": wait + "async function t() { try { await until(() => true); } catch ({ message }) { throw new Error(String(message)); } }",
      "catch-void-error.ts": wait + "async function t() { await until(() => true).catch((e) => { void e; }); }",
      "try-void-error.ts": wait + "async function t() { try { await until(() => true); } catch (e) { void e; } }",
      "catch-dead-result.ts": wait + "async function t() { await until(() => true).catch((e) => e); }",
      "catch-negated.ts": wait + "async function t() { await until(() => true).catch((e) => { expect(!e).toBe(false); }); }",
      "catch-named.ts": wait + "function rethrow(e: unknown): never { throw e; }\nasync function t() { await until(() => true).catch(rethrow); }",
      "try-cause.ts": wait + "async function t() { try { await until(() => true); } catch (e) { throw new Error('wrapped', { cause: e }); } }",
      "try-returned-string.ts": wait + "async function t() { try { await until(() => true); } catch (e) { return String(e); } }",
      "catch-stored-asserted.ts": wait + "async function t() { let w = ''; await until(() => true).catch((e) => { w = `gave up: ${String(e)}`; }); expect(1, w).toBe(1); }",
      "try-shorthand.ts": wait + "async function t() { try { await until(() => true); } catch (e) { throw Object.assign(new Error('x'), { e }); } }",
      "try-overwrite.ts": wait + "async function t() { try { await until(() => true); } catch (e) { e = new Error('other'); throw e; } }",
      "try-overwrite-nested.ts": wait + "async function t() { try { await until(() => true); } catch (e) { const swap = () => { e = 1; }; swap(); throw e; } }",
      // verify-qa's three probes (error-flow-probes.ts at e6c0a3a82): findings.
      "qa-opaque-call.ts": wait + "function discardError(_error: unknown): string { return 'constant'; }\nasync function t() { await until(() => true).catch((error: unknown) => { const summary = discardError(error); expect(summary).toBe('constant'); }); }",
      "qa-overwrite-before-sink.ts": wait + "async function t() { let evidence: unknown = 'constant'; await until(() => true).catch((error: unknown) => { evidence = String(error); evidence = 'constant'; }); expect(evidence).toBe('constant'); }",
      "qa-uncalled-nested-log.ts": wait + "async function t() { await until(() => true).catch((error: unknown) => { const reportLater = () => console.error(error); void reportLater; }); }",
      // Handled: the binding itself is thrown, returned, asserted or logged, in the catch's own body.
      "try-rethrow.ts": wait + "async function t() { try { await until(() => true); } catch (e) { throw e; } }",
      "try-returned.ts": wait + "async function t() { try { await until(() => true); } catch (e) { return e; } }",
      "catch-logged.ts": wait + "async function t() { await until(() => true).catch((e) => { console.error('gave up', e); }); }",
      "catch-asserted.ts": wait + "async function t() { await until(() => true).catch((e) => { expect(e).toBeUndefined(); }); }",
      "catch-result-asserted.ts": wait + "async function t() { const r = await until(() => true).catch((e) => e); expect(r).toBeUndefined(); }",
      // Not a wait, or not a call of one here.
      "not-a-wait.ts": "export {};\nasync function fetchIt() { return 1; }\nasync function t() { await fetchIt().catch(() => {}); try { await fetchIt(); } catch { } }",
      "nested.ts": wait + "async function t() { try { const f = () => until(() => true); } catch { } }",
      "imported-name.ts": "export {};\ndeclare function until(ok: () => boolean): Promise<void>;\nasync function t() { await until(() => true).catch(() => {}); }",
    });
    expect(r.swallowed).toEqual([
      "catch-empty.ts:3", "catch-unread.ts:3", "try-empty.ts:4", "try-unread.ts:4", "try-flag.ts:3", "catch-decision.ts:3",
      "catch-void.ts:3", "catch-read.ts:3", "try-read.ts:3", "catch-destructure.ts:3", "try-destructure.ts:3",
      "catch-void-error.ts:3", "try-void-error.ts:3", "catch-dead-result.ts:3", "catch-negated.ts:3", "catch-named.ts:4",
      "try-cause.ts:3", "try-returned-string.ts:3", "catch-stored-asserted.ts:3", "try-shorthand.ts:3", "try-overwrite.ts:3", "try-overwrite-nested.ts:3",
      "qa-opaque-call.ts:4", "qa-overwrite-before-sink.ts:3", "qa-uncalled-nested-log.ts:3",
    ]);
    expect(r.waitCalls).toBe(31);   // one until() call in each of the 31 files that define it (nested's is inside a callback, still a call)
  });

  it("workspaces-axq: a stored .catch() result counts only where that binding itself reaches a sink, and a write to the error binding through a destructuring pattern or a for-in/of head is a write (its own controls)", () => {
    const wait = "export {};\nasync function until(ok: () => boolean) { const bound = waitBound(9); while (!ok()) { if (bound.expired()) throw waitTimedOut('x', bound); await nap(); } }\n";
    const r = swallowedWaits({
      // verify-qa's two attempt-3 probes (ruling-probes.ts at 56217bda1), then the shapes around them: findings.
      "qa-discarded-stored.ts": wait + "async function t() { const unused = await until(() => true).catch((error: unknown) => error); void unused; }",
      "qa-destructuring-write.ts": wait + "async function t() { await until(() => true).catch((error: unknown) => { ([error] = [new Error('replacement')]); throw error; }); }",
      "stored-unread.ts": wait + "async function t() { const r = await until(() => true).catch((e) => e); }",
      "stored-stringified.ts": wait + "async function t() { const r = await until(() => true).catch((e) => e); expect(String(r)).toBe(''); }",
      "stored-overwritten.ts": wait + "async function t() { let r = await until(() => true).catch((e) => e); r = undefined; expect(r).toBeUndefined(); }",
      "stored-nested-sink.ts": wait + "async function t() { const r = await until(() => true).catch((e) => e); const later = () => expect(r).toBeUndefined(); void later; }",
      "stored-destructured.ts": wait + "async function t() { const [r] = [await until(() => true).catch((e) => e)]; expect(r).toBeUndefined(); }",
      "stored-assigned.ts": wait + "async function t() { let r: unknown; r = await until(() => true).catch((e) => e); expect(r).toBeUndefined(); }",
      "result-in-condition.ts": wait + "async function t() { if (await until(() => true).catch((e) => e)) { expect(1).toBe(1); } }",
      "result-copied.ts": wait + "async function t() { const r = await until(() => true).catch((e) => e); const s = r; expect(s).toBeUndefined(); }",
      "result-passed-to-call.ts": wait + "async function t() { expect(String(await until(() => true).catch((e) => e))).toBe(''); }",
      "catch-shorthand-write.ts": wait + "async function t() { await until(() => true).catch((e) => { ({ e } = { e: 1 }); throw e; }); }",
      "try-shorthand-write.ts": wait + "async function t() { try { await until(() => true); } catch (e) { ({ e } = { e: 1 }); throw e; } }",
      "catch-property-write.ts": wait + "async function t() { await until(() => true).catch((e) => { ({ a: e } = { a: 1 }); throw e; }); }",
      "catch-default-write.ts": wait + "async function t() { await until(() => true).catch((e) => { [e = 1] = []; throw e; }); }",
      "catch-nested-write.ts": wait + "async function t() { await until(() => true).catch((e) => { [[e]] = [[1]]; throw e; }); }",
      "catch-rest-write.ts": wait + "async function t() { await until(() => true).catch((e) => { [...e] = [1]; throw e; }); }",
      "catch-for-of-write.ts": wait + "async function t() { await until(() => true).catch((e) => { for (e of [1]) { } throw e; }); }",
      "try-for-in-write.ts": wait + "async function t() { try { await until(() => true); } catch (e) { for (e in { a: 1 }) { } throw e; } }",
      // Handled: the stored result itself thrown, logged, returned or asserted; the error binding only read inside a pattern.
      "stored-thrown.ts": wait + "async function t() { const r = await until(() => true).catch((e) => e); if (r !== undefined) throw r; }",
      "stored-let-logged.ts": wait + "async function t() { let r = await until(() => true).catch((e) => e); console.error(r); }",
      "stored-returned.ts": wait + "async function t() { const r = await until(() => true).catch((e) => e); return r; }",
      "result-asserted-inline.ts": wait + "async function t() { expect(await until(() => true).catch((e) => e)).toBeUndefined(); }",
      "catch-pattern-reads-error.ts": wait + "async function t() { await until(() => true).catch((e) => { let x: unknown; [x] = [e]; ({ a: x } = { a: e }); void x; throw e; }); }",
      "try-pattern-reads-error.ts": wait + "async function t() { try { await until(() => true); } catch (e) { let x: unknown; [x] = [e]; throw e; } }",
    });
    expect(r.swallowed).toEqual([
      "qa-discarded-stored.ts:3", "qa-destructuring-write.ts:3", "stored-unread.ts:3", "stored-stringified.ts:3",
      "stored-overwritten.ts:3", "stored-nested-sink.ts:3", "stored-destructured.ts:3", "stored-assigned.ts:3",
      "result-in-condition.ts:3", "result-copied.ts:3", "result-passed-to-call.ts:3", "catch-shorthand-write.ts:3", "try-shorthand-write.ts:3",
      "catch-property-write.ts:3", "catch-default-write.ts:3", "catch-nested-write.ts:3", "catch-rest-write.ts:3",
      "catch-for-of-write.ts:3", "try-for-in-write.ts:3",
    ]);
    expect(r.waitCalls).toBe(25);   // one until() call in each row
  });

  it.each([
    // [package, the fewest wait calls it makes (so a clean result is not a blind scanner)]
    ["daemon", 100],
    ["tui", 5],
    ["ui", 5],
    ["cli", 2],
  ])("every wait error the %s tests catch is itself thrown, returned, asserted or logged", (name, minWaitCalls) => {
    const dir = name === "daemon" ? TEST_DIR : join(TEST_DIR, "..", "..", name, "test");
    const program = testProgram(name === "daemon" ? join(TEST_DIR, "..", "tsconfig.test.json") : join(dir, "tsconfig.json"));
    const r = swallowedWaits({}, { program, fileNames: testSources(dir), root: dir });
    expect(r.swallowed).toEqual([]);
    expect(r.waitCalls).toBeGreaterThanOrEqual(minWaitCalls);
  }, 300_000);
});
