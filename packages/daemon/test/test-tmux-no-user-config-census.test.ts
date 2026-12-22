// workspaces-4bm (incident workspaces-ve1): no tmux the test tree starts loads a user's config.
//
// Two seats started private tmux servers that still loaded the owner's ~/.tmux.conf; tmux-continuum restored his saved sessions
// into them and one keystroke ran in a restored real shell. A private socket is not enough: with no `-f`, tmux loads
// $HOME/.tmux.conf and the XDG config, and the test tree runs with the owner's real HOME in one opt-in mode
// (OPENRIG_E2E_REAL_CODEX=1 keeps it, test/hermetic-env.setup.ts). Measured at f080364d4: hermetic-tmux.test.ts's sentinel server
// (`{ ...process.env }`, no -f) would have loaded the owner's config in that mode. The rule: every real tmux the test tree starts
// passes `-f /dev/null`.
//  A. Structural (TypeScript AST over every test file): each call to an exec function whose program is the literal `tmux` passes an
//     argv array literal holding "-f", "/dev/null" (a `-V` probe, which starts no server and reads no config, is the one exemption).
//  B. Text: each `/bin/sh -c "tmux …"` string (generated fixture code included, which the AST sees only as text) carries
//     `-f /dev/null`, and so does the hermetic scaffold's tmux wrapper, which every tmux the daemon starts under a scaffold goes
//     through.
//  C. Behavioural: a .tmux.conf planted in the scaffold's HOME (and its XDG config dir) is not loaded by a server started through
//     the wrapper; the same plant IS loaded by a server started without -f in the same private dirs (positive control). Both
//     servers are started through the binary's path held in a variable, on private sockets, and stopped.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { prepareHermeticEnv, type HermeticScaffold } from "./helpers/hermetic-env.js";
import { EXEC_CALLEES } from "./helpers/tmux-exec-scanner.js";
import { isRealAdapterTest, REAL_ADAPTER_TESTS } from "./helpers/private-tmux-env.js";
import { must } from "./helpers/must.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../..");
/** This file: its instrument rows hold tmux calls and strings as data, so the census does not read itself. */
const SELF = path.relative(REPO_ROOT, fileURLToPath(import.meta.url)).split(path.sep).join("/");

function testFiles(): string[] {
  const r = spawnSync("git", ["-C", REPO_ROOT, "ls-files", "-z", "--", "packages", "test"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ls-files failed: ${r.stderr}`);
  return r.stdout.split("\0").filter((f) => f !== SELF && /\.(ts|mjs|js)$/.test(f) && !f.endsWith(".d.ts") && /(^test\/|^packages\/[^/]+\/test\/)/.test(f));
}

const staticText = (node: ts.Node): string | null =>
  ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : null;

interface TmuxCall { file: string; line: number; noConfig: boolean; versionProbe: boolean }

function parseSourceFile(file: string, source: string): ts.SourceFile {
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, /\.(js|mjs)$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS);
}

/** Every exec call whose program is the literal `tmux` (or a path ending /tmux), with whether its argv carries -f /dev/null. */
export function tmuxExecCalls(file: string, source: string, preParsed?: ts.SourceFile): TmuxCall[] {
  const sf = preParsed ?? parseSourceFile(file, source);
  const out: TmuxCall[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
      const program = staticText(must(node.arguments[0]));
      if (name !== null && EXEC_CALLEES.has(name) && program !== null && (program.trim() === "tmux" || program.trim().endsWith("/tmux"))) {
        const argv = node.arguments[1];
        const items = argv && ts.isArrayLiteralExpression(argv) ? argv.elements.map(staticText) : [];
        const noConfig = items.some((v, i) => v === "-f" && items[i + 1] === "/dev/null");
        out.push({ file, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, noConfig, versionProbe: items.length === 1 && items[0] === "-V" });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** Every `"-c", "tmux …"` shell string in a text (code or generated code), with whether it carries -f /dev/null. */
export function shellTmuxStrings(file: string, source: string): { file: string; line: number; noConfig: boolean }[] {
  const out: { file: string; line: number; noConfig: boolean }[] = [];
  source.split("\n").forEach((line, i) => {
    for (const m of line.matchAll(/["'`]-c["'`],\s*["'`](tmux\s[^"'`]*)/g)) out.push({ file, line: i + 1, noConfig: /(^|\s)-f \/dev\/null(\s|$)/.test(must(m[1])) });
  });
  return out;
}

const literalText = (node: ts.Node): string | null =>
  staticText(node) ?? (ts.isTemplateExpression(node) ? node.head.text + node.templateSpans.map((s) => "${}" + s.literal.text).join("") : null);

/**
 * Every tmux command inside a shell script a test hands to `-c` (workspaces-4bm, verify-sec FAIL at e3a59ed73: the watchdog's
 * `tmux -S "$2" kill-server` lives in the WATCHDOG template, which `"-c", WATCHDOG` runs, and neither A nor B read it). The
 * operand is read when it is a string or template literal, or an identifier bound to one in the same file; one built at run time
 * is not read (a boundary, said in the hand-back). Each command runs from `tmux` to the next shell separator.
 */
export function dashCScriptTmux(file: string, source: string, preParsed?: ts.SourceFile): { file: string; line: number; command: string; noConfig: boolean }[] {
  const sf = preParsed ?? parseSourceFile(file, source);
  const consts: Map<string, ts.Node> = new Map();
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && literalText(node.initializer) !== null) consts.set(node.name.text, node.initializer);
    ts.forEachChild(node, collect);
  };
  collect(sf);
  const out: { file: string; line: number; command: string; noConfig: boolean }[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isArrayLiteralExpression(node)) {
      node.elements.forEach((el, i) => {
        const operand = node.elements[i + 1];
        if (staticText(el) !== "-c" || !operand) return;
        const script = ts.isIdentifier(operand) ? consts.get(operand.text) : operand;
        const text = script ? literalText(script) : null;
        if (!script || text === null) return;
        const first = sf.getLineAndCharacterOfPosition(script.getStart(sf)).line + 1;
        text.split("\n").forEach((l, j) => {
          for (const m of l.matchAll(/(?:^|[\s;&|(])(tmux\s(?:>&|[^;&|\n])*)/g)) {
            out.push({ file, line: first + j, command: must(m[1]).trim(), noConfig: /(^|\s)-f \/dev\/null(\s|$)/.test(must(m[1])) });
          }
        });
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/**
 * tmux commands in a `-c` script that carry no -f and are right not to: each is a CLIENT command on a socket the test owns, which
 * starts no server and so loads no config (a config is read by a server when it starts; C below measures that kill-server on a
 * socket with no server creates none). Keyed by file and exact command; the list is exact.
 */
const CLIENT_ON_OWNED_SOCKET: Record<string, string> = {
  'packages/daemon/test/helpers/orphan-reaper.ts: tmux -S "$2" kill-server >/dev/null 2>&1':
    "the watchdog stops the tmux servers on the sockets it was armed with; reapWhenOwnerDies runs assertOwnedTmuxSocket on each before arming (an absolute -S path outside tmux's shared per-user directory), and kill-server is a client command that starts no server",
};

/** Files whose `sh -c tmux …` strings are data a test compares, never run; each with why. The list is exact. */
const NOT_RUN: Record<string, string> = {
  "packages/daemon/test/terminal-provider-ride.test.ts": "expected values in a layout plan (toEqual); the test runs no command, and `tmux attach` starts no server",
};

/** Whole-test-tree AST scan limit: parses 3,700+ test files (3.6 to 4.6 s alone, >20 s under load 40-60; workspaces-9eojs). */
const FULL_TREE_AST_TIMEOUT_MS = 120_000;

describe("A/B. every tmux the test tree starts passes -f /dev/null (workspaces-4bm)", () => {
  const files = testFiles();
  const sourceCache: Map<string, string> = new Map();
  const astCache: Map<string, ts.SourceFile> = new Map();
  const read = (f: string): string => {
    const cached = sourceCache.get(f);
    if (cached !== undefined) return cached;
    const text = fs.readFileSync(path.join(REPO_ROOT, f), "utf8");
    sourceCache.set(f, text);
    return text;
  };
  const parse = (f: string): ts.SourceFile => {
    const cached = astCache.get(f);
    if (cached !== undefined) return cached;
    const sf = parseSourceFile(f, read(f));
    astCache.set(f, sf);
    return sf;
  };

  it("A. every exec of tmux (other than a -V probe) passes an argv holding -f /dev/null", () => {
    const calls = files.flatMap((f) => tmuxExecCalls(f, read(f), parse(f)));
    // Positive control: the population, across the helpers and the real-tmux suites.
    expect(calls.filter((c) => !c.versionProbe).length).toBeGreaterThanOrEqual(15);
    expect(calls.some((c) => c.file === "packages/daemon/test/hermetic-tmux.test.ts" && c.noConfig)).toBe(true);
    expect(calls.filter((c) => !c.versionProbe && !c.noConfig).map((c) => `${c.file}:${String(c.line)}`)).toEqual([]);
  }, FULL_TREE_AST_TIMEOUT_MS);

  it("B. every sh -c tmux string carries -f /dev/null, and so does the scaffold's tmux wrapper", () => {
    const strings = files.flatMap((f) => shellTmuxStrings(f, read(f)));
    expect(strings.length, "positive control: the scaffold servers' `tmux -D` strings").toBeGreaterThanOrEqual(3);
    expect(strings.filter((s) => !s.noConfig && !(s.file in NOT_RUN)).map((s) => `${s.file}:${String(s.line)}`)).toEqual([]);
    expect([...new Set(strings.filter((s) => !s.noConfig && s.file in NOT_RUN).map((s) => s.file))].sort(), "the list is exact").toEqual(Object.keys(NOT_RUN).sort());
    expect(read("packages/daemon/test/helpers/hermetic-env.ts")).toContain('spawnSync("tmux", ["-S", socketPath, "-f", "/dev/null", ...process.argv.slice(2)]');
  });

  it("the census sees the watchdog's tmux in orphan-reaper.ts's WATCHDOG template (workspaces-4bm, verify-sec FAIL at e3a59ed73)", () => {
    const f = "packages/daemon/test/helpers/orphan-reaper.ts";
    const watchdogLine = read(f).split("\n").findIndex((l) => l.includes('tmux -S "$2" kill-server')) + 1;
    expect(watchdogLine, "the WATCHDOG template's tmux line exists").toBeGreaterThan(0);
    const seen = [...tmuxExecCalls(f, read(f), parse(f)), ...shellTmuxStrings(f, read(f)), ...dashCScriptTmux(f, read(f), parse(f))];
    expect(seen.map((s) => `${s.file}:${String(s.line)}`)).toContain(`${f}:${String(watchdogLine)}`);
  });

  it("every tmux command in a -c script carries -f /dev/null or is a listed client command on an owned socket, and the list is exact", () => {
    const commands = files.flatMap((f) => dashCScriptTmux(f, read(f), parse(f)));
    const key = (c: { file: string; command: string }): string => `${c.file}: ${c.command}`;
    // Positive control: the scaffold-server fixtures (with -f), the watchdog (without) and the ride's layout data.
    expect(commands.length, "positive control").toBeGreaterThanOrEqual(4);
    expect(commands.some((c) => c.noConfig), "positive control: a -c script holding -f /dev/null").toBe(true);
    expect(commands.filter((c) => !c.noConfig && !(c.file in NOT_RUN) && !(key(c) in CLIENT_ON_OWNED_SOCKET)).map((c) => `${c.file}:${String(c.line)} ${c.command}`)).toEqual([]);
    expect([...new Set(commands.filter((c) => key(c) in CLIENT_ON_OWNED_SOCKET).map(key))].sort(), "the list is exact").toEqual(Object.keys(CLIENT_ON_OWNED_SOCKET).sort());
  }, FULL_TREE_AST_TIMEOUT_MS);

  it("the -c instrument: it reads a literal, a template and a same-file const, keeps 2>&1 inside a command, and reads no run-time operand", () => {
    expect(dashCScriptTmux("x.ts", 'spawn("/bin/sh", ["-c", "tmux -S s kill-server >/dev/null 2>&1 & echo"]);')).toEqual([{ file: "x.ts", line: 1, command: "tmux -S s kill-server >/dev/null 2>&1", noConfig: false }]);
    expect(dashCScriptTmux("x.ts", "spawn(sh, [\"-c\", `cd ${d}\ntmux -f /dev/null -D &`]);")).toEqual([{ file: "x.ts", line: 2, command: "tmux -f /dev/null -D", noConfig: true }]);
    expect(dashCScriptTmux("x.ts", "const W = `a\ntmux) tmux -S \"$2\" kill-server ;;`;\nspawn(sh, [\"-c\", W]);"), "an identifier resolves to its const, at the const's lines").toEqual([{ file: "x.ts", line: 2, command: 'tmux -S "$2" kill-server', noConfig: false }]);
    expect(dashCScriptTmux("x.ts", 'spawn(sh, ["-c", build()]); const t = "tmux new-session";'), "a run-time operand, and a string no -c runs").toEqual([]);
  });

  // workspaces-4bq: the named exceptions no instrument above can read. A real-adapter test hands the product TmuxAdapter a real exec, so
  // its tmux commands are the adapter's own, built at run time, and its new-session carries no -f. Each is right without it because its
  // environment comes from privateTmuxEnv (HOME, XDG_CONFIG_HOME and TMUX_TMPDIR inside its own root, checked before any tmux starts),
  // pinned per file by real-tmux-private-env-census.test.ts. The list is REAL_ADAPTER_TESTS, shared with that file, and exact.
  it("D. a test whose tmux commands are the product adapter's runs them under a pinned private env, and the list is exact", () => {
    const found = files.filter((f) => isRealAdapterTest(read(f))).sort();
    expect(found.length, "positive control: the real-adapter tests").toBeGreaterThanOrEqual(4);
    expect(found, "the list is exact").toEqual(Object.keys(REAL_ADAPTER_TESTS).sort());
    for (const f of found) expect(read(f), `${f} builds its env with privateTmuxEnv`).toMatch(/privateTmuxEnv\(/);
  });

  it("the D instrument: a real exec handed to the adapter is found, a fake one is not", () => {
    // Built from pieces, so this file's own text is not a real-adapter test to the population scans.
    const ctor = "new Tmux" + "Adapter(";
    expect(isRealAdapterTest(ctor + '(cmd) => new Promise((r) => execFile("/bin/sh", ["-c", cmd], { env, encoding: "utf8" }, r)));')).toBe(true);
    expect(isRealAdapterTest(ctor + "x, y, (argv) => execFile(argv[0]!, argv.slice(1), { env: e }, cb));")).toBe(true);
    expect(isRealAdapterTest(ctor + "x, y, (argv) => execFile(must(argv[0]), argv.slice(1), { env: e }, cb));")).toBe(true);
    expect(isRealAdapterTest(ctor + "async (cmd) => { calls.push(cmd); return \"\"; });")).toBe(false);
  });

  it("the instruments: a call or a string without -f is found, a -V probe is exempt, a string inside test data is not a call", () => {
    expect(tmuxExecCalls("x.ts", 'execFileSync("tmux", ["new-session"]);')).toEqual([{ file: "x.ts", line: 1, noConfig: false, versionProbe: false }]);
    expect(must(tmuxExecCalls("x.ts", 'execFileSync("tmux", ["-S", s, "-f", "/dev/null", "kill-server"]);')[0]).noConfig).toBe(true);
    expect(must(tmuxExecCalls("x.ts", 'execFileSync("tmux", ["-f", "/home/u/.tmux.conf", "new-session"]);')[0]).noConfig, "-f naming a real config is not -f /dev/null").toBe(false);
    expect(must(shellTmuxStrings("x.ts", 'spawn("/bin/sh", ["-c", "tmux -f ~/.tmux.conf -D &"])')[0]).noConfig).toBe(false);
    expect(must(tmuxExecCalls("x.ts", 'execFileSync("tmux", ["-V"]);')[0]).versionProbe).toBe(true);
    expect(must(tmuxExecCalls("x.ts", 'execFileSync("tmux", args);')[0]).noConfig, "an argv the census cannot read is not proof").toBe(false);
    expect(tmuxExecCalls("x.ts", 'const t = `spawnSync("tmux", args)`;')).toEqual([]);
    expect(shellTmuxStrings("x.ts", 'spawn("/bin/sh", ["-c", "tmux -D &"])')).toEqual([{ file: "x.ts", line: 1, noConfig: false }]);
    expect(must(shellTmuxStrings("x.ts", 'spawn("/bin/sh", ["-c", "tmux -f /dev/null -D &"])')[0]).noConfig).toBe(true);
  });
});

const TMUX_BIN = spawnSync("sh", ["-c", "command -v tmux"], { encoding: "utf8" }).stdout.trim();

describe.skipIf(!TMUX_BIN)("C. a server the scaffold's wrapper starts loads no config planted in its HOME (workspaces-4bm)", () => {
  const scaffolds: HermeticScaffold[] = [];
  const stops: (() => void)[] = [];
  afterEach(() => {
    for (const stop of stops.splice(0)) { try { stop(); } catch { /* gone */ } }
    for (const s of scaffolds.splice(0)) s.cleanup();
  });

  it("the plant is read by a server started without -f (control), and not by one started through the wrapper", () => {
    const s = prepareHermeticEnv({ baseEnv: { PATH: process.env["PATH"] } });
    scaffolds.push(s);
    const marker = "set -g @openrig_tmux_census loaded\n";
    fs.writeFileSync(path.join(s.home, ".tmux.conf"), marker);
    fs.mkdirSync(path.join(s.home, ".config", "tmux"), { recursive: true });
    fs.writeFileSync(path.join(s.home, ".config", "tmux", "tmux.conf"), marker);
    const env = { ...s.tmuxEnv };
    // Control: the real binary, no -f, the scaffold's HOME, its own socket under the scaffold root.
    const controlSocket = path.join(s.root, "control.sock");
    const bin = TMUX_BIN;
    execFileSync(bin, ["-S", controlSocket, "new-session", "-d", "-s", "c", "sleep 60"], { env });
    stops.push(() => execFileSync(bin, ["-S", controlSocket, "kill-server"], { env, stdio: "ignore" }));
    expect(execFileSync(bin, ["-S", controlSocket, "show", "-gqv", "@openrig_tmux_census"], { env, encoding: "utf8" }).trim(),
      "positive control: a server started without -f in these dirs reads the plant").toBe("loaded");
    // Through the wrapper, as every tmux the daemon starts under a scaffold: no config.
    const wrapper = path.join(s.root, "bin", "tmux");
    execFileSync(wrapper, ["new-session", "-d", "-s", "w", "sleep 60"], { env: s.env });
    stops.push(() => execFileSync(wrapper, ["kill-server"], { env: s.env, stdio: "ignore" }));
    expect(execFileSync(wrapper, ["show", "-gqv", "@openrig_tmux_census"], { env: s.env, encoding: "utf8" }).trim()).toBe("");
  });

  it("a client kill-server on an owned socket with no server starts none, so it loads no config (the CLIENT_ON_OWNED_SOCKET reason)", () => {
    const s = prepareHermeticEnv({ baseEnv: { PATH: process.env["PATH"] } });
    scaffolds.push(s);
    fs.writeFileSync(path.join(s.home, ".tmux.conf"), "set -g @openrig_tmux_census loaded\n");
    const socket = path.join(s.root, "client-only.sock");
    const r = spawnSync(TMUX_BIN, ["-S", socket, "kill-server"], { env: { ...s.tmuxEnv }, encoding: "utf8" });
    expect(r.status, "kill-server with no server fails").not.toBe(0);
    expect(fs.existsSync(socket), "no server was started on the socket").toBe(false);
  });
});
