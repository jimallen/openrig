// workspaces-wzl: a private hc core that a test starts itself must be reaped when the test's worker dies before its afterAll. A stopped
// daemon run left an hc-input.real core (/tmp/hci-*: herdr-core serve, its hold, 8 terminal programs) alive for good, and once serve was
// stopped by hand its hold started another. o9o.163 had given the two PrivateCore helpers their owner-death guard
// (helpers/private-core-guard.ts); six test files started a core of their own the same way (a fresh root, hcServerUntilUp, a stop in
// afterAll) with none. They now arm a PrivateCoreGuard on the core's env; this census keeps the next one from starting a core without.
//
// workspaces-djh: six cli real-hc tests did the same (cores left behind a killed run), two of them through a verb that starts a core
// implicitly, so the census covers every package's tests and counts those verbs.
//
// Structural, over every test source of packages/{daemon,cli,tui,ui}/test (the TypeScript parser, no type checker). A direct start is a
// call of hcServerUntilUp or hcServerUntilUpResult, any call that passes the array ["server", "start" | "restart"], or a spawn of the hc
// binary itself (spawn, spawnSync, execFile, execFileSync of HC, hc or "hc") whose arguments start a core when none is running:
// the CLI's one list of those, HC_CORE_AUTOSTART in packages/cli/src/tmux-health.ts, read here through startsHcCore (verify-qa:
// the census must not keep a second list). Those verbs through a scratch core's own wrapper (s.run([...])) are not counted: that core is the wrapper's,
// with its own reaper. Its env is the start's second argument (hcServerUntilUp(hc, env, verb)) or the `env` property of an object
// argument; a name declared as `{ ...other, ... }` stands for `other` unless it sets XDG_RUNTIME_DIR itself (the guard selects by
// that entry alone). It is guarded when the same file assigns
// `new PrivateCoreGuard(<that env, the same expression text>, ...)` to a name or a property and calls `.arm()` on that name or property,
// in source order: the guard is built, then armed, then the start (a guard armed after the start leaves the window open). Source order
// approximates run order: a start inside a function written above the arm but called before it would pass; no test has that shape.
// Every other start is listed below with the reason it needs no guard of its own; the list must match the tree exactly, so an entry
// cannot go stale and a new unguarded start is a decision, not a silent pass.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { HC_CORE_AUTOSTART, startsHcCore } from "../../cli/src/tmux-health.js";

import { censusTimeout } from "./helpers/wait-timeout.js";
import { must } from "./helpers/must.js";
// workspaces-8or4: this census costs 6.7 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(6_700) });

const PACKAGES = fileURLToPath(new URL("../../", import.meta.url));
const TEST_ROOTS = ["daemon/test", "cli/test", "tui/test", "ui/test"];

function testSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : testSources(full);
    return /\.(ts|tsx|mts|cts)$/.test(e.name) ? [full] : [];
  });
}

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => { walk(child, visit); });
}

const START_HELPERS = ["hcServerUntilUp", "hcServerUntilUpResult"];
const calleeName = (call: ts.CallExpression): string | null => ts.isIdentifier(call.expression) ? call.expression.text
  : ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : null;
const startsServer = (arg: ts.Expression): boolean => {
  if (!ts.isArrayLiteralExpression(arg) || arg.elements.length < 2) return false;
  const [first, second] = arg.elements;
  return Boolean(first && second && ts.isStringLiteral(first) && first.text === "server" && ts.isStringLiteral(second) && ["start", "restart"].includes(second.text));
};
const SPAWNS = ["spawn", "spawnSync", "execFile", "execFileSync"];
const HC_PROGRAM = /^(?:this\.)?(?:HC|hc)!?$|^must\((?:this\.)?(?:HC|hc)\)$|^["'`]hc["'`]$/;
const words = (arg: ts.Expression | undefined): string[] => arg && ts.isArrayLiteralExpression(arg)
  ? arg.elements.map((e) => ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e) ? e.text : "") : [];
/** A spawn of the hc binary whose arguments start a core when none is running (the CLI's list, through startsHcCore). */
const autostartsCore = (call: ts.CallExpression, name: string | null, source: ts.SourceFile): boolean => {
  if (name === null || !SPAWNS.includes(name) || !call.arguments[0] || !HC_PROGRAM.test(call.arguments[0].getText(source))) return false;
  return startsHcCore(words(call.arguments[1]));
};

export interface CoreStart { line: number; env: string | null; guarded: boolean }

/** Every direct core start in one source, and whether a PrivateCoreGuard on the same env is built, then armed, before it in that source. */
export function coreStarts(fileName: string, text: string): CoreStart[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const guards: { holder: string; env: string; at: number }[] = []; // holder: a name or a property, as written
  const arms: { holder: string; at: number }[] = [];
  const starts: { line: number; env: string | null; at: number }[] = [];
  const alias: Map<string, string> = new Map(); // `const x = { ...y, ... }` with no XDG_RUNTIME_DIR of its own: x selects y's core
  walk(source, (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && ts.isObjectLiteralExpression(n.initializer)) {
      const [first, ...rest] = n.initializer.properties;
      const ownRuntime = rest.some((p) => !ts.isSpreadAssignment(p) && p.name.getText(source) === "XDG_RUNTIME_DIR");
      if (first && ts.isSpreadAssignment(first) && !ownRuntime) alias.set(n.name.text, first.expression.getText(source));
    }
    const holderOf = (node: ts.Node): string | null => {
      const p = ts.isSourceFile(node) ? undefined : node.parent;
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
    if (!isHelper && !n.arguments.some(startsServer) && !autostartsCore(n, name, source)) return;
    let env: string | null = isHelper && n.arguments.length >= 2 && !ts.isArrowFunction(must(n.arguments[0])) ? must(n.arguments[1]).getText(source) : null;
    for (const arg of n.arguments) {
      if (!ts.isObjectLiteralExpression(arg)) continue;
      for (const prop of arg.properties) {
        if (ts.isPropertyAssignment(prop) && prop.name.getText(source) === "env") env = prop.initializer.getText(source);
        if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "env") env = "env";
      }
    }
    starts.push({ line: source.getLineAndCharacterOfPosition(n.getStart(source)).line + 1, env, at: n.getStart(source) });
  });
  const resolve = (env: string): string => { for (let i = 0; i < 8 && alias.has(env); i++) env = must(alias.get(env)); return env; };
  return starts.map(({ line, env, at }) => ({ line, env, guarded: env !== null && guards.some((g) => resolve(g.env) === resolve(env)
    && arms.some((a) => a.holder === g.holder && g.at < a.at && a.at < at)) }));
}

/** Starts that need no guard of their own, by file: how many, and why. The tree must match this exactly. */
const NEEDS_NO_GUARD: Record<string, { count: number; why: string }> = {
  "daemon/test/helpers/hc-scratch.ts": { count: 2, why: "hcServerUntilUp's own body (each of its callers is censused), and startHcScratch, which arms reapWhenOwnerDies on the core's runtime dir before it starts the core (o9o.90)" },
  "daemon/test/hc-connect-core.real.test.ts": { count: 1, why: "the foreign core shares the PrivateCore's runtime dir, so that core's guard selects it" },
  "daemon/test/hc-launch-refusal.real.test.ts": { count: 1, why: "a restart of a startHcScratch core, whose own reaper selects it by its runtime dir" },
  "daemon/test/hc-version-swap.real.test.ts": { count: 1, why: "a restart of a startHcScratch core, whose own reaper selects it by its runtime dir" },
  "daemon/test/launch-failure-scenarios.integration.test.ts": { count: 1, why: "`hc ls` on the scenario's own core while the scenario daemon is up; its env is the scaffold's (OPENRIG_HOME=<scaffold>), which the scenario daemon's reaper selects (helpers/scenario-daemon.ts, environ), so a core it started would be reaped too" },
  "daemon/test/hc-scratch.test.ts": { count: 1, why: "macOS only: hc is expected to refuse the start (exit 2), and a core it did start is stopped at once" },
};

describe("every private hc core a test starts itself is guarded against its worker's death (workspaces-wzl, workspaces-djh)", () => {
  it("the tree: each direct start is guarded by a PrivateCoreGuard on its own env, or listed with its reason, and the list is exact", () => {
    const all = TEST_ROOTS.flatMap((root) => testSources(join(PACKAGES, root))).filter((f) => !f.endsWith("private-core-guard-census.test.ts"))
      .map((f) => ({ file: relative(PACKAGES, f).replace(/\\/g, "/"), starts: coreStarts(f, readFileSync(f, "utf8")) }))
      .filter((f) => f.starts.length > 0);
    const guarded = all.flatMap((f) => f.starts.filter((s) => s.guarded).map((s) => `${f.file}:${String(s.line)}`));
    const unguarded: Record<string, number> = {};
    for (const f of all) { const n = f.starts.filter((s) => !s.guarded).length; if (n > 0) unguarded[f.file] = n; }
    expect(unguarded).toEqual(Object.fromEntries(Object.entries(NEEDS_NO_GUARD).map(([file, { count }]) => [file, count])));
    // Positive control: the guarded starts are found (the six files of this unit and the two PrivateCore helpers), so a matching
    // unguarded list cannot come from a census that finds nothing.
    expect(guarded.length, JSON.stringify(guarded)).toBeGreaterThanOrEqual(10);
    // workspaces-djh: the cli files that start a core are found, every one guarded (their implicit starts included).
    expect([...new Set(guarded.filter((g) => g.startsWith("cli/")).map((g) => g.replace(/:\d+$/, "")))].sort()).toEqual([
      "cli/test/chatroom-hc-core.real.test.ts", "cli/test/destroy-enumeration-failure.real.test.ts", "cli/test/destroy-hc.real.test.ts",
      "cli/test/hc-core-probe.real.test.ts", "cli/test/hc-health.real.test.ts", "cli/test/shared-tui.real.test.ts",
    ]);
  });

  const PRE = `import { PrivateCoreGuard } from "./helpers/private-core-guard.js";\n`;
  // Built from the verb: hc-private-core-start-budget-census.test.ts allowlists every test file whose text holds a bare server spawn, and these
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
    // workspaces-djh: verbs that start a core implicitly, spawned on the hc binary itself.
    ["hc ls with no guard starts a core", `spawnSync(HC, ["ls", "--json"], { env, encoding: "utf8" });`, [false]],
    ["must(hc) ls with no guard starts a core", `spawnSync(must(hc), ["ls", "--json"], { env, encoding: "utf8" });`, [false]],
    ["hc ls under an armed guard", `const guard = new PrivateCoreGuard(env, root, "t"); guard.arm(); spawnSync(HC, ["ls", "--all", "--json"], { env });`, [true]],
    ["hc run --bg by name, no guard", `execFileSync("hc", ["run", "--bg", "--", "sh"], { env });`, [false]],
    ["hc server status, no guard", `spawnSync(HC!, ["server", "status", "--json"], { env });`, [false]],
    ["hc schema, no guard", `spawnSync(HC, ["schema"], { env });`, [false]],
    ["hc --skill, no guard", `execFileSync(HC, ["--skill"], { env });`, [false]],
    ["hc get, no guard", `spawnSync(HC, ["get", "t1", "--json"], { env });`, [false]],
    ["hc schema under an armed guard", `const guard = new PrivateCoreGuard(env, root, "t"); guard.arm(); spawnSync(HC, ["schema"], { env });`, [true]],
    ["hc server stop starts nothing", `spawnSync(HC, ["server", "stop"], { env });`, []],
    ["hc --version starts nothing", `execFileSync(HC, ["--version"], { env });`, []],
    // The census reads the CLI's list, so every entry of it is a start here: a verb added there is counted here with no edit.
    ...HC_CORE_AUTOSTART.map((entry) => [`every listed entry counts: hc ${entry.join(" ")}`, `spawnSync(HC, ${JSON.stringify([...entry])}, { env });`, [false]] as const),
    ["another program's run is not hc's", `spawnSync("npm", ["run", "build"], { env });`, []],
    ["a scratch core's own wrapper is not counted", `s.run(["ls", "--json"]); scratch.run(["run", "--bg", "sh"]);`, []],
    // An env built by spreading another selects the same core, unless it sets its own runtime dir.
    ["a spread copy of the guarded env", `const guard = new PrivateCoreGuard(env, root, "t"); guard.arm(); const cleanEnv = { ...env }; hcServerUntilUp(HC, cleanEnv, "start");`, [true]],
    ["a spread copy with more entries", `const guard = new PrivateCoreGuard(env2, root, "t"); guard.arm(); const callerEnv = { ...env2, ...secrets }; spawnSync(HC, ["run", "--bg"], { env: callerEnv });`, [true]],
    ["a spread copy that sets its own runtime dir", `const guard = new PrivateCoreGuard(env, root, "t"); guard.arm(); const other = { ...env, XDG_RUNTIME_DIR: elsewhere }; hcServerUntilUp(HC, other, "start");`, [false]],
  ] as const)("%s", (_name, body, want) => {
    expect(coreStarts("row.ts", PRE + body).map((s) => s.guarded)).toEqual(want);
  });
});
