// workspaces-8w5l: the census of every timer (setInterval / setTimeout / setImmediate) in packages/daemon/src whose callback lets a promise float: an expression
// statement or `void` whose type is thenable and which no .catch (or two-argument .then) ends, or an async callback. A timer ignores what its callback
// returns, so such a rejection is unhandled and Node 22 ends the daemon on it. Found by the TypeScript checker. THE BOUND: a timer's own callback body plus the body of every function that callback calls directly; a float two or more calls deep
// is not seen (a fixture states it), and is filed rather than claimed (workspaces-zqai holds the known three-deep TerminalSessionBroker site).
// A float is allowed only where the promise's own function cannot reject (audited below, with the reason); everything else goes through runTimerTask
// (src/domain/timer-edge.ts) or catches on its own. The count of timer sites is the positive control: a census that saw none would pass anything.
import { describe, expect, it, vi } from "vitest";
import { dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { censusTimeout } from "./helpers/wait-timeout.js";
import { must } from "./helpers/must.js";
// workspaces-8or4: this census costs 6.2 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(6_200) });

const TIMERS = new Set(["setInterval", "setTimeout", "setImmediate"]);
/** `file|statement` of floats whose function cannot reject, each with the reason it was read as safe. */
const AUDITED_SAFE: Record<string, string> = {
  "src/domain/seat-messaging/message-pump.ts|void this.tick();": "tick -> pass(), whose whole body is try/catch",
  "src/domain/simulator-lifecycle.ts|void this.sweepOverCap();": "sweepOverCap reads the cap in try/catch and enqueue() ends in .catch",
  "src/domain/seat-model-error-loop-notice.ts|void this.tick();": "tick is one try/catch/finally that logs",
  "src/domain/idle-seat-alert-notice.ts|void this.tick();": "tick is one try/catch/finally that logs",
  "src/domain/background-held-seat-notice.ts|void this.tick();": "tick is one try/catch/finally that logs",
  "src/startup.ts|void nativeSweep();": "nativeSweep is one try/catch/finally that logs",
  "src/startup.ts|void hcSweep();": "hcSweep ends in .catch that logs",
  "src/adapters/node-claude-auth-status.ts|void finish({ code: null, signal: null });": "finish's cleanup is in try/catch and it always resolves",
  "src/adapters/bounded-probe-exec.ts|void end().catch(() => undefined).then(() => { reject(new ProbeTimeoutError(cmd, timeoutMs)); });": "end() failure is caught first; the last link only calls reject() and constructs an Error, neither of which throws",
  "src/domain/seat-identity-reconciler.ts|void this.reconcileAll();": "pocg.10.5.1 N1 adds the catch (not on this base); drop this entry when it lands",
};

/** The census over one program. A timer's callback is read in its own body AND one call further: every function the body calls (a named method or function, resolved by the checker) has its own body read the same way.
 *  The review of this unit found a Slack socket's `replace()` reached from a liveness timer ending in `void connect()`: one call past the callback's own body, which the first form of this census never read. */
function floatingTimers(program: ts.Program, root: string, inScope: (fileName: string) => boolean): { sites: number; floats: string[] } {
  const checker = program.getTypeChecker();
  const thenable = (t: ts.Type | undefined): boolean => {
    if (!t) return false;
    if (t.isUnion()) return t.types.some(thenable);
    return t.getProperty("then") !== undefined;
  };
  const unwrap = (e: ts.Expression): ts.Expression => {
    let x = e;
    while (ts.isParenthesizedExpression(x) || ts.isVoidExpression(x)) x = x.expression;
    return x;
  };
  const handled = (expr: ts.Expression): boolean => {
    const e = unwrap(expr);
    if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)) {
      const name = e.expression.name.text;
      if (name === "catch") return true;
      if (name === "then" && e.arguments.length >= 2) return true;
      // O1 (review): the LAST link decides. `p.catch(f).then(g)` leaves g's own rejection unhandled, so a chain whose final link is a one-argument then, or a finally, is not handled.
    }
    return false;
  };
  const callbackOf = (arg: ts.Expression | undefined): ts.FunctionLikeDeclaration | null => {
    if (!arg) return null;
    if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) return arg;
    let sym = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(arg) ? arg.name : arg);
    if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
    const d = sym?.declarations?.[0];
    if (d && (ts.isMethodDeclaration(d) || ts.isFunctionDeclaration(d))) return d;
    if (d && ts.isVariableDeclaration(d) && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) return d.initializer;
    return null;
  };
  const isAsync = (fn: ts.FunctionLikeDeclaration): boolean => Boolean(ts.getModifiers(fn)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword));
  let sites = 0;
  const floats: string[] = [];
  const floatsIn = (body: ts.Node, owner: ts.Node): void => {
    const rel = relative(root, owner.getSourceFile().fileName);
    const inBody = (m: ts.Node): void => {
      if (ts.isFunctionLike(m) && m !== body) return;
      if (ts.isExpressionStatement(m)) {
        const x = unwrap(m.expression);
        if (!ts.isAwaitExpression(x) && (ts.isCallExpression(x) || ts.isNewExpression(x)) && thenable(checker.getTypeAtLocation(x)) && !handled(m.expression)) {
          const entry = `${rel}|${m.getText().replace(/\s+/g, " ")}`;
          if (!floats.includes(entry)) floats.push(entry);
        }
      }
      ts.forEachChild(m, inBody);
    };
    inBody(body);
  };
  const calleesOf = (body: ts.Node): ts.FunctionLikeDeclaration[] => {
    const out: ts.FunctionLikeDeclaration[] = [];
    const walk = (m: ts.Node): void => {
      if (ts.isCallExpression(m)) {
        const callee = callbackOf(m.expression);
        if (callee?.body && inScope(callee.getSourceFile().fileName) && !out.includes(callee)) out.push(callee);
      }
      ts.forEachChild(m, walk);
    };
    walk(body);
    return out;
  };
  for (const sf of program.getSourceFiles()) {
    if (!inScope(sf.fileName) || sf.isDeclarationFile) continue;
    const rel = relative(root, sf.fileName);
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) {
        const e = n.expression;
        const name = ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : "";
        if (TIMERS.has(name)) {
          sites++;
          const cb = callbackOf(n.arguments[0]);
          if (cb) {
            if (isAsync(cb)) floats.push(`${rel}|async callback of ${must(n.arguments[0]).getText()}`);
            if (cb.body) {
              floatsIn(cb.body, cb);
              for (const callee of calleesOf(cb.body)) floatsIn(must(callee.body), callee);
            }
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return { sites, floats };
}

function srcProgram(): { program: ts.Program; root: string } {
  const cfgPath = fileURLToPath(new URL("../tsconfig.json", import.meta.url));
  const root = dirname(cfgPath);
  const cfg = ts.readConfigFile(cfgPath, (f) => ts.sys.readFile(f));
  const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, root);
  return { program: ts.createProgram(parsed.fileNames, parsed.options), root };
}

/** A program of one in-memory file, to prove the instrument itself: what it must see and what it must leave alone. */
function fixtureFloats(source: string): string[] {
  const name = "/fixture/timer-fixture.ts";
  const host = ts.createCompilerHost({ target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, strict: true, lib: ["lib.es2022.d.ts"] });
  const readFile = host.readFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  host.readFile = (f) => (f === name ? source : readFile(f));
  host.fileExists = (f) => f === name || fileExists(f);
  host.getSourceFile = ((f: string, lang: ts.ScriptTarget) => {
    const text = f === name ? source : readFile(f);
    return text === undefined ? undefined : ts.createSourceFile(f, text, lang, true);
  });
  const program = ts.createProgram([name], { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, strict: true, lib: ["lib.es2022.d.ts"], types: [], noEmit: true }, host);
  return floatingTimers(program, "/fixture", (f) => f === name).floats;
}

describe("the census instrument sees one call past the callback's own body (a fixture)", () => {
  const timer = "declare function setInterval(cb: () => void, ms: number): unknown;\n";
  it("a timer whose callback calls a method that ends in a floating async call is found, at the method's statement", () => {
    const found = fixtureFloats(`${timer}class C {
      async connect(): Promise<void> { throw new Error("x"); }
      replace(): void { void this.connect(); }
      start(): void { setInterval(() => { this.replace(); }, 10); }
    }`);
    expect(found).toEqual(["timer-fixture.ts|void this.connect();"]);
  });
  it("the same shape with the rejection caught is not reported (the hop does not invent findings)", () => {
    const found = fixtureFloats(`${timer}class C {
      async connect(): Promise<void> { throw new Error("x"); }
      replace(): void { this.connect().catch(() => undefined); }
      start(): void { setInterval(() => { this.replace(); }, 10); }
    }`);
    expect(found).toEqual([]);
  });
  it("O1: a catch followed by a one-argument then is still a float (the then's own rejection is unhandled); a chain ending in the catch is not", () => {
    const head = `${timer}class C { async run(): Promise<void> {} start(): void { setInterval(() => { `;
    expect(fixtureFloats(`${head}void this.run().catch(() => undefined).then(() => { throw new Error("g"); }); }, 10); } }`)).toHaveLength(1);
    expect(fixtureFloats(`${head}void this.run().then(() => undefined).catch(() => undefined); }, 10); } }`)).toEqual([]);
  });
  it("THE STATED BOUND: a float two calls deep is NOT reported (the census reads the callback and the functions it calls, no further; a deeper one is filed, not claimed)", () => {
    const found = fixtureFloats(`${timer}class C {
      async connect(): Promise<void> { throw new Error("x"); }
      inner(): void { void this.connect(); }
      outer(): void { this.inner(); }
      start(): void { setInterval(() => { this.outer(); }, 10); }
    }`);
    expect(found).toEqual([]);
  });
  it("a callback with no float in its own body and a clean callee reports nothing, and a direct float is still found", () => {
    expect(fixtureFloats(`${timer}class C { go(): void {} start(): void { setInterval(() => { this.go(); }, 10); } }`)).toEqual([]);
    expect(fixtureFloats(`${timer}class C { async run(): Promise<void> {} start(): void { setInterval(() => { void this.run(); }, 10); } }`)).toHaveLength(1);
  });
});

describe("timer callbacks, and the functions they call directly, handle their promises' rejections (a ratchet: one call deep, not every depth)", () => {
  it("no timer callback body, nor the body of a function it calls, floats a promise that can reject, outside the audited list", () => {
    const { program, root } = srcProgram();
    const { sites, floats } = floatingTimers(program, root, (f) => f.includes("/packages/daemon/src/"));
    expect(sites).toBeGreaterThan(100); // positive control: the census saw the timers
    const unexpected = floats.filter((f) => !(f in AUDITED_SAFE));
    expect(unexpected).toEqual([]);
    // the audited list is not vacuous: most of it is still seen floating (a fixed entry may be dropped, but not all of them silently)
    expect(floats.filter((f) => f in AUDITED_SAFE).length).toBeGreaterThanOrEqual(5);
  }, 180_000);
});
