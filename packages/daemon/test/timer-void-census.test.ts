// workspaces-8w5l: the census of every timer (setInterval / setTimeout / setImmediate) in packages/daemon/src whose callback lets a promise float: an expression
// statement or `void` whose type is thenable and which no .catch (or two-argument .then) ends, or an async callback. A timer ignores what its callback
// returns, so such a rejection is unhandled and Node 22 ends the daemon on it. Found by the TypeScript checker, one hop into a named callback.
// A float is allowed only where the promise's own function cannot reject (audited below, with the reason); everything else goes through runTimerTask
// (src/domain/timer-edge.ts) or catches on its own. The count of timer sites is the positive control: a census that saw none would pass anything.
import { describe, expect, it } from "vitest";
import { dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const TIMERS = new Set(["setInterval", "setTimeout", "setImmediate"]);
/** `file|statement` of floats whose function cannot reject, each with the reason it was read as safe. */
const AUDITED_SAFE: Record<string, string> = {
  "src/domain/seat-messaging/message-pump.ts|void this.tick();": "tick -> pass(), whose whole body is try/catch",
  "src/domain/simulator-lifecycle.ts|void this.sweepOverCap();": "sweepOverCap reads the cap in try/catch and enqueue() ends in .catch",
  "src/domain/seat-model-error-loop-notice.ts|void this.tick();": "tick is one try/catch/finally that logs",
  "src/domain/idle-seat-alert-notice.ts|void this.tick();": "tick is one try/catch/finally that logs",
  "src/startup.ts|void nativeSweep();": "nativeSweep is one try/catch/finally that logs",
  "src/startup.ts|void hcSweep();": "hcSweep ends in .catch that logs",
  "src/adapters/node-claude-auth-status.ts|void finish({ code: null, signal: null });": "finish's cleanup is in try/catch and it always resolves",
  "src/domain/seat-identity-reconciler.ts|void this.reconcileAll();": "pocg.10.5.1 N1 adds the catch (not on this base); drop this entry when it lands",
};

function floatingTimers(): { sites: number; floats: string[] } {
  const cfgPath = fileURLToPath(new URL("../tsconfig.json", import.meta.url));
  const root = dirname(cfgPath);
  const cfg = ts.readConfigFile(cfgPath, (f) => ts.sys.readFile(f));
  const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, root);
  const program = ts.createProgram(parsed.fileNames, parsed.options);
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
      if (name === "then" || name === "finally") return handled(e.expression.expression);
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
  for (const sf of program.getSourceFiles()) {
    if (!sf.fileName.includes("/packages/daemon/src/") || sf.isDeclarationFile) continue;
    const rel = relative(root, sf.fileName);
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) {
        const e = n.expression;
        const name = ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : "";
        if (TIMERS.has(name)) {
          sites++;
          const cb = callbackOf(n.arguments[0]);
          if (cb) {
            if (isAsync(cb)) floats.push(`${rel}|async callback of ${n.arguments[0]!.getText()}`);
            if (cb.body) {
              const inBody = (m: ts.Node): void => {
                if (ts.isFunctionLike(m) && m !== cb.body) return;
                if (ts.isExpressionStatement(m)) {
                  const x = unwrap(m.expression);
                  if (!ts.isAwaitExpression(x) && (ts.isCallExpression(x) || ts.isNewExpression(x)) && thenable(checker.getTypeAtLocation(x)) && !handled(m.expression)) {
                    floats.push(`${rel}|${m.getText().replace(/\s+/g, " ")}`);
                  }
                }
                ts.forEachChild(m, inBody);
              };
              inBody(cb.body);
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

describe("every timer callback that starts a promise handles its rejection", () => {
  it("no timer callback floats a promise that can reject, outside the audited list", () => {
    const { sites, floats } = floatingTimers();
    expect(sites).toBeGreaterThan(100); // positive control: the census saw the timers
    const unexpected = floats.filter((f) => !(f in AUDITED_SAFE));
    expect(unexpected).toEqual([]);
    // the audited list is not vacuous: most of it is still seen floating (a fixed entry may be dropped, but not all of them silently)
    expect(floats.filter((f) => f in AUDITED_SAFE).length).toBeGreaterThanOrEqual(5);
  }, 180_000);
});
