// workspaces-wzl: a private hc core that a test starts itself must be reaped when the test's worker dies before its afterAll. A stopped
// daemon run left an hc-input.real core (/tmp/hci-*: herdr-core serve, its hold, 8 terminal programs) alive for good, and once serve was
// stopped by hand its hold started another. o9o.163 had given the two PrivateCore helpers their owner-death guard
// (helpers/private-core-guard.ts); six test files started a core of their own the same way (a fresh root, hcServerUntilUp, a stop in
// afterAll) with none. They now arm a PrivateCoreGuard on the core's env; this census keeps the next one from starting a core without.
//
// Structural, over every daemon test source (the TypeScript parser, no type checker). A direct start is a call of hcServerUntilUp or
// hcServerUntilUpResult, or any call that passes the array ["server", "start" | "restart"]. Its env is the start's second argument
// (hcServerUntilUp(hc, env, verb)) or the `env` property of an object argument. It is guarded when the same file assigns
// `new PrivateCoreGuard(<that env, the same expression text>, ...)` to a name or a property and calls `.arm()` on that name or property,
// in source order: the guard is built, then armed, then the start (a guard armed after the start leaves the window open). Source order
// approximates run order: a start inside a function written above the arm but called before it would pass; no test has that shape.
// Every other start is listed below with the reason it needs no guard of its own; the list must match the tree exactly, so an entry
// cannot go stale and a new unguarded start is a decision, not a silent pass.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const TEST_DIR = fileURLToPath(new URL(".", import.meta.url));

function testSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : testSources(full);
    return /\.(ts|mts|cts)$/.test(e.name) ? [full] : [];
  });
}

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

const START_HELPERS = ["hcServerUntilUp", "hcServerUntilUpResult"];
const calleeName = (call: ts.CallExpression): string | null => ts.isIdentifier(call.expression) ? call.expression.text
  : ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : null;
const startsServer = (arg: ts.Expression): boolean => ts.isArrayLiteralExpression(arg) && arg.elements.length >= 2
  && ts.isStringLiteral(arg.elements[0]!) && arg.elements[0].text === "server"
  && ts.isStringLiteral(arg.elements[1]!) && ["start", "restart"].includes(arg.elements[1].text);

export interface CoreStart { line: number; env: string | null; guarded: boolean }

/** Every direct core start in one source, and whether a PrivateCoreGuard on the same env is built, then armed, before it in that source. */
export function coreStarts(fileName: string, text: string): CoreStart[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const guards: Array<{ holder: string; env: string; at: number }> = []; // holder: a name or a property, as written
  const arms: Array<{ holder: string; at: number }> = [];
  const starts: Array<{ line: number; env: string | null; at: number }> = [];
  walk(source, (n) => {
    const holderOf = (node: ts.Node): string | null => {
      const p = node.parent;
      if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
      if (p && ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && p.right === node) return p.left.getText(source);
      return null;
    };
    if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "PrivateCoreGuard" && n.arguments?.[0]) {
      const holder = holderOf(n);
      if (holder) guards.push({ holder, env: n.arguments[0].getText(source), at: n.getStart(source) });
    }
    if (!ts.isCallExpression(n)) return;
    const name = calleeName(n);
    if (name === "arm" && ts.isPropertyAccessExpression(n.expression)) arms.push({ holder: n.expression.expression.getText(source), at: n.getStart(source) });
    const isHelper = name !== null && START_HELPERS.includes(name);
    if (!isHelper && !n.arguments.some(startsServer)) return;
    let env: string | null = isHelper && n.arguments.length >= 2 && !ts.isArrowFunction(n.arguments[0]!) ? n.arguments[1]!.getText(source) : null;
    for (const arg of n.arguments) {
      if (!ts.isObjectLiteralExpression(arg)) continue;
      for (const prop of arg.properties) {
        if (ts.isPropertyAssignment(prop) && prop.name.getText(source) === "env") env = prop.initializer.getText(source);
        if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "env") env = "env";
      }
    }
    starts.push({ line: source.getLineAndCharacterOfPosition(n.getStart(source)).line + 1, env, at: n.getStart(source) });
  });
  return starts.map(({ line, env, at }) => ({ line, env, guarded: env !== null && guards.some((g) => g.env === env
    && arms.some((a) => a.holder === g.holder && g.at < a.at && a.at < at)) }));
}

/** Starts that need no guard of their own, by file: how many, and why. The tree must match this exactly. */
const NEEDS_NO_GUARD: Record<string, { count: number; why: string }> = {
  "helpers/hc-scratch.ts": { count: 2, why: "hcServerUntilUp's own body (each of its callers is censused), and startHcScratch, which arms reapWhenOwnerDies on the core's runtime dir before it starts the core (o9o.90)" },
  "hc-connect-core.real.test.ts": { count: 1, why: "the foreign core shares the PrivateCore's runtime dir, so that core's guard selects it" },
  "hc-launch-refusal.real.test.ts": { count: 1, why: "a restart of a startHcScratch core, whose own reaper selects it by its runtime dir" },
  "hc-version-swap.real.test.ts": { count: 1, why: "a restart of a startHcScratch core, whose own reaper selects it by its runtime dir" },
  "hc-scratch.test.ts": { count: 1, why: "macOS only: hc is expected to refuse the start (exit 2), and a core it did start is stopped at once" },
};

describe("every private hc core a test starts itself is guarded against its worker's death (workspaces-wzl)", () => {
  it("the tree: each direct start is guarded by a PrivateCoreGuard on its own env, or listed with its reason, and the list is exact", () => {
    const all = testSources(TEST_DIR).filter((f) => !f.endsWith("private-core-guard-census.test.ts"))
      .map((f) => ({ file: relative(TEST_DIR, f).replace(/\\/g, "/"), starts: coreStarts(f, readFileSync(f, "utf8")) }))
      .filter((f) => f.starts.length > 0);
    const guarded = all.flatMap((f) => f.starts.filter((s) => s.guarded).map((s) => `${f.file}:${s.line}`));
    const unguarded: Record<string, number> = {};
    for (const f of all) { const n = f.starts.filter((s) => !s.guarded).length; if (n > 0) unguarded[f.file] = n; }
    expect(unguarded).toEqual(Object.fromEntries(Object.entries(NEEDS_NO_GUARD).map(([file, { count }]) => [file, count])));
    // Positive control: the guarded starts are found (the six files of this unit and the two PrivateCore helpers), so a matching
    // unguarded list cannot come from a census that finds nothing.
    expect(guarded.length, JSON.stringify(guarded)).toBeGreaterThanOrEqual(10);
  });

  const PRE = `import { PrivateCoreGuard } from "./helpers/private-core-guard.js";\n`;
  // Built from the verb: hc-private-core-start-budget.test.ts allowlists every test file whose text holds a bare server spawn, and these
  // rows are source text for the parser, not spawns.
  const server = (verb: string): string => `["server", "${verb}"]`;
  it.each([
    ["a start with no guard", `hcServerUntilUp(HC, env, "start");`, [false]],
    ["a start armed on its own env", `const guard = new PrivateCoreGuard(env, root, "t"); guard.arm(); hcServerUntilUp(HC, env, "start");`, [true]],
    ["a guard built but never armed", `const guard = new PrivateCoreGuard(env, root, "t"); hcServerUntilUp(HC, env, "start");`, [false]],
    ["a guard armed on another env", `const guard = new PrivateCoreGuard(other, root, "t"); guard.arm(); hcServerUntilUp(HC, env, "start");`, [false]],
    ["an armed guard held as a property", `this.guard = new PrivateCoreGuard(this.env, this.root, "t"); this.guard.arm(); hcServerUntilUp(this.hc, this.env, "restart");`, [true]],
    ["another guard armed, not the one on this env", `const g1 = new PrivateCoreGuard(env, root, "t"); const g2 = new PrivateCoreGuard(other, root, "t"); g2.arm(); hcServerUntilUp(HC, env, "start");`, [false]],
    ["a spawned start, guarded", `const guard = new PrivateCoreGuard(env, root, "t"); guard.arm(); spawnSync(HC, ${server("start")}, { env, stdio: "ignore" });`, [true]],
    ["a spawned restart with no guard", `spawnSync(bin, ${server("restart")}, { env: scratch.env });`, [false]],
    ["a stop is not a start", `spawnSync(HC, ${server("stop")}, { env, stdio: "ignore" });`, []],
    // Source order: the guard is built, then armed, then the core starts. A guard armed after the start leaves the window open.
    ["a guard armed only after the start", `const guard = new PrivateCoreGuard(env, root, "t"); hcServerUntilUp(HC, env, "start"); guard.arm();`, [false]],
    ["a guard built and armed only after the start", `hcServerUntilUp(HC, env, "start"); const guard = new PrivateCoreGuard(env, root, "t"); guard.arm();`, [false]],
    ["an arm between two starts guards only the later one", `const guard = new PrivateCoreGuard(env, root, "t"); hcServerUntilUp(HC, env, "start"); guard.arm(); hcServerUntilUp(HC, env, "restart");`, [false, true]],
    ["an arm before the guard is built", `this.guard.arm(); this.guard = new PrivateCoreGuard(this.env, this.root, "t"); hcServerUntilUp(this.hc, this.env, "start");`, [false]],
    ["a restart later in the file, under the guard armed before the first start", `const guard = new PrivateCoreGuard(env, root, "t"); guard.arm(); hcServerUntilUp(HC, env, "start"); hcServerUntilUp(HC, env, "restart");`, [true, true]],
  ] as const)("%s", (_name, body, want) => {
    expect(coreStarts("row.ts", PRE + body).map((s) => s.guarded)).toEqual(want);
  });
});
