// OF-232 — no test-spawned daemon binds a non-loopback address.
//
// Measured on Sparky (release 54, fork/main f9d74d0f): a test that spawned the production entrypoint with only OPENRIG_PORT took
// the daemon's DEFAULT bind plan, loopback plus the host's own Tailscale address, and died on "listen EADDRINUSE 100.76.25.39:
// 45509". The same default was a test daemon reachable (and unauthenticated: the tailnet is the daemon's only auth boundary) on
// the tailnet for as long as the test ran. Two halves:
//
//  A. A STRUCTURAL census (TypeScript AST, not text): every test file in every package that both names the daemon entrypoint
//     (a string literal ending src/index.ts or dist/index.js) and calls spawn/fork/execFile is classified. A daemon spawner must
//     go through spawnDaemonEntrypoint (the helper that pins the bind host); a file that names an index file but starts
//     something else is listed with the reason. An unclassified file fails: a new spawner cannot arrive unpinned.
//  B. A BEHAVIOURAL check on the address actually bound, on any host: the child sees a fake Tailscale interface (the default bind
//     plan then listens on 100.64.0.1). A pinned daemon reports only loopback listeners; a control that is not pinned fails
//     naming 100.64.0.1, which proves the instrument sees the tailnet attempt. The scenario-daemon route (`rig daemon start`
//     under the hermetic scaffold) is checked the same way where the CLI and an hc binary exist.
// workspaces-06u5: the pin is the daemon's loopback test listener, OPENRIG_TEST_LISTENER=loopback (decision D2; honoured only off the
// default home). OPENRIG_BIND_HOST now accepts only a tailnet address of the host (D1), so it can no longer pin loopback.
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareHermeticEnv, type HermeticScaffold } from "./helpers/hermetic-env.js";
import { findHc, startHcScratch, type HcScratch } from "./helpers/hc-scratch.js";
import { getFreeLoopbackPort, killIfRunning, spawnDaemonEntrypoint, TEST_DAEMON_BIND_HOST } from "./helpers/daemon-entrypoint.js";
import { spawnScenarioDaemon, type ScenarioDaemon } from "./helpers/scenario-daemon.js";
import { MAX_LOAD_SCALE, censusTimeout } from "./helpers/wait-timeout.js";
import { must } from "./helpers/must.js";

// workspaces-8or4: this census costs 29.1 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(29_100) });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../..");
const PRELOAD = path.join(HERE, "fixtures/fake-tailnet-interface.mjs");
const FAKE_TAILNET_ADDRESS = "100.64.0.1";
const CEILING_MS = 300_000;

const LOOPBACK = (host: string): boolean => host === "localhost" || host === "::1" || host === "[::1]" || /^127(\.\d{1,3}){3}$/.test(host);

// ---- A. structural census ---------------------------------------------------------------------------------------------------

const SPAWN_CALLEES = new Set(["spawn", "spawnSync", "fork", "execFile", "execFileSync"]);
const ENTRYPOINT_LITERAL = /(^|\/)(src|dist)\/index\.(ts|js)$/;
/** A literal names the DAEMON's index file: relative to a daemon test (and not another package's), or through a `daemon/` path. */
function namesDaemonEntrypoint(literal: string, pkg: string): boolean {
  if (!ENTRYPOINT_LITERAL.test(literal)) return false;
  return /(^|\/)daemon\//.test(literal) || (pkg === "daemon" && !/(^|\/)(cli|tui|ui)\//.test(literal));
}

interface FileFacts { file: string; entrypointLiteral: boolean; spawnCalls: number; importsPinnedHelper: boolean }

function testFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx|mts|mjs|js)$/.test(entry.name)) out.push(full);
    }
  };
  for (const pkg of fs.readdirSync(path.join(REPO_ROOT, "packages"))) {
    const dir = path.join(REPO_ROOT, "packages", pkg, "test");
    if (fs.existsSync(dir)) walk(dir);
  }
  return out.sort();
}

function factsOf(file: string): FileFacts {
  const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const pkg = path.relative(REPO_ROOT, file).split(path.sep)[1] ?? "";
  const facts: FileFacts = { file: path.relative(REPO_ROOT, file), entrypointLiteral: false, spawnCalls: 0, importsPinnedHelper: false };
  const visit = (node: ts.Node): void => {
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && namesDaemonEntrypoint(node.text, pkg)) facts.entrypointLiteral = true;
    if (ts.isCallExpression(node)) {
      const callee = ts.isIdentifier(node.expression) ? node.expression.text : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : "";
      if (SPAWN_CALLEES.has(callee)) facts.spawnCalls++;
    }
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && /helpers\/daemon-entrypoint(\.js)?$/.test(node.moduleSpecifier.text)) {
      const named = node.importClause?.namedBindings;
      if (named && ts.isNamedImports(named) && named.elements.some((e) => (e.propertyName ?? e.name).text === "spawnDaemonEntrypoint")) facts.importsPinnedHelper = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return facts;
}

/** Files that name an index file and spawn something, and why none of them starts a daemon unpinned. Keyed by repo-relative path. */
const NOT_A_DAEMON_SPAWN: Record<string, string> = {
  "packages/daemon/test/helpers/daemon-entrypoint.ts": "the helper itself: its spawn sets OPENRIG_TEST_LISTENER=loopback (half B runs it)",
  "packages/daemon/test/test-daemon-loopback-census.test.ts": "this file: its one raw spawn is the unpinned CONTROL, on purpose, under a fake interface",
  "packages/daemon/test/slow-op-recorder-shutdown.test.ts": "its daemon pin goes through the helper; the remaining spawn imports src/index.ts as a module under --eval (not a direct run, no startServer, no listener)",
  "packages/daemon/test/l553-cooperative-pruner.test.ts": "its daemon uses the pinned helper; the separate spawn verifies a child-only account-home override and reads no daemon entrypoint",
  "packages/cli/test/daemon-lifecycle.test.ts": "names daemon/dist/index.js as a path the lifecycle resolves; its spawn is a vi.fn fake, no process starts",
  "packages/daemon/test/instance-home-spelling-startup.test.ts": "refusal probes require deliberately ambiguous home, database and transcript paths the helper cannot supply; each child gets env-isolated private HOME and XDG, OPENRIG_TEST_LISTENER=loopback, port 0, and kernel/core startup disabled",
  "packages/daemon/test/daemon-cwd-anchor.test.ts": "reads src/index.ts as text; its spawnSync runs fixtures/daemon-cwd-anchor-probe.ts, which binds nothing",
  "packages/daemon/test/process-start-clock.test.ts": "reads src/index.ts as text; its spawn is `sleep`",
};

describe("A. the only test code that spawns the daemon entrypoint is the loopback-pinning helper", () => {
  const all = testFiles().map(factsOf);
  const candidates = all.filter((f) => f.entrypointLiteral && f.spawnCalls > 0).map((f) => f.file).sort();

  it("enumerates the population (positive control: files in several packages, and the known spawner is found)", () => {
    expect(all.length).toBeGreaterThan(500);
    expect(new Set(all.map((f) => f.file.split("/")[1])).size).toBeGreaterThanOrEqual(3);
    expect(candidates).toContain("packages/daemon/test/helpers/daemon-entrypoint.ts");
  });

  it("set-equality, count and set: every file that names the daemon entrypoint and spawns is the helper or listed with its reason", () => {
    const listed = Object.keys(NOT_A_DAEMON_SPAWN).sort();
    expect(candidates, `a test file spawns the daemon entrypoint outside test/helpers/daemon-entrypoint.ts (an unpinned spawn binds the host's Tailscale address too); candidates=${String(candidates.length)}`).toEqual(listed);
  });

  it("the two former raw spawners now use the helper (the simulator test names no entrypoint literal any more)", () => {
    const users = all.filter((f) => f.importsPinnedHelper).map((f) => f.file);
    expect(users).toEqual(expect.arrayContaining([
      "packages/daemon/test/simulator-lifecycle-process.test.ts",
      "packages/daemon/test/slow-op-recorder-shutdown.test.ts",
    ]));
    expect(all.find((f) => f.file === "packages/daemon/test/simulator-lifecycle-process.test.ts")?.entrypointLiteral).toBe(false);
  });
});

// ---- B. behavioural: the address actually bound -----------------------------------------------------------------------------

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-of232-"));
  tempDirs.push(dir);
  return dir;
}
const running: (() => void)[] = [];
afterEach(() => {
  for (const stop of running.splice(0)) stop();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function listeningHosts(stdout: string): string[] {
  return [...stdout.matchAll(/OpenRig daemon listening on http:\/\/(\[[^\]]+\]|[^:/\s]+):(\d+)/g)].map((m) => must(m[1]));
}

describe("B. a test daemon binds loopback only, on a host that looks like it has a tailnet", () => {
  it("the production-entrypoint helper: every listener the daemon reports, and its bind plan, are loopback", async () => {
    const home = tempDir();
    const daemon = await spawnDaemonEntrypoint({
      home,
      nodeArgs: ["--import", pathToFileURL(PRELOAD).href],
      readyTimeoutMs: (CEILING_MS - 20_000) / MAX_LOAD_SCALE,  // workspaces-c2q: the wait's base is a quarter of the ceiling's budget, so at MAX_LOAD_SCALE it stretches to the same 280 s
    });
    running.push(() => { killIfRunning(daemon.child); });
    const hosts = listeningHosts(daemon.stdout());
    expect(hosts.length, `no listener line in: ${daemon.stdout()}`).toBeGreaterThan(0);
    expect(hosts.filter((h) => !LOOPBACK(h)), `non-loopback listener(s): ${hosts.join(", ")}`).toEqual([]);
    expect(fs.existsSync(path.join(home, "terminal-token")), "workspaces-06u5: the daemon mints no terminal token").toBe(false);
    const health = (await (await fetch(`http://${TEST_DAEMON_BIND_HOST}:${String(daemon.port)}/healthz`)).json()) as { bind?: { mode: string; hosts: string[] } };
    expect(health.bind?.mode).toBe("test");
    expect(health.bind?.hosts.filter((h) => !LOOPBACK(h))).toEqual([]);
    expect(daemon.stderr()).not.toContain(FAKE_TAILNET_ADDRESS);
  }, CEILING_MS);

  it("a port lost between reservation and bind (EADDRINUSE) is retried on another port instead of failing the test", async () => {
    // A listener holds the first port the helper is offered, on loopback: the daemon's loopback bind to it fails with EADDRINUSE.
    const holder = createServer();
    await new Promise<void>((resolve) => holder.listen(0, TEST_DAEMON_BIND_HOST, resolve));
    running.push(() => holder.close());
    const held = (holder.address() as { port: number }).port;
    const offered: number[] = [];
    const daemon = await spawnDaemonEntrypoint({
      home: tempDir(),
      readyTimeoutMs: (CEILING_MS - 20_000) / MAX_LOAD_SCALE,  // workspaces-c2q: the wait's base is a quarter of the ceiling's budget, so at MAX_LOAD_SCALE it stretches to the same 280 s
      portSource: async () => { const port = offered.length === 0 ? held : await getFreeLoopbackPort(); offered.push(port); return port; },
    });
    running.push(() => { killIfRunning(daemon.child); });
    expect(offered.length).toBe(2);
    expect(daemon.port).toBe(offered[1]);
    expect(daemon.port).not.toBe(held);
  }, CEILING_MS);

  it("CONTROL: the same child without the pin takes the default plan and tries the tailnet address (the instrument sees it)", async () => {
    const home = tempDir();
    const child = spawn(process.execPath, ["--import", "tsx", "--import", pathToFileURL(PRELOAD).href, path.resolve(HERE, "../src/index.ts")], {
      env: { ...process.env, OPENRIG_NO_KERNEL: "1", OPENRIG_HOME: home, OPENRIG_DB: path.join(home, "openrig.sqlite"), OPENRIG_PORT: "0", OPENRIG_URL: "", OPENRIG_BIND_HOST: "", OPENRIG_TEST_LISTENER: "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    running.push(() => { killIfRunning(child); });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) { stream.setEncoding("utf8"); stream.on("data", (c: string) => { output += c; }); }
    // Bounded: a daemon that did NOT refuse the fake address (it bound something else) must fail the row, not hang it.
    const exitedInTime = await Promise.race([
      new Promise<boolean>((resolve) => child.once("exit", () => { resolve(true); })),
      new Promise<boolean>((resolve) => setTimeout(() => { resolve(false); }, 120_000)),
    ]);
    expect(exitedInTime, `the unpinned daemon stayed up instead of refusing ${FAKE_TAILNET_ADDRESS}: ${output}`).toBe(true);
    // The fake address is on no interface, so the bind to it is refused, and the refusal names it.
    expect(output).toContain(FAKE_TAILNET_ADDRESS);
    expect(output).toMatch(/EADDRNOTAVAIL/);
  }, CEILING_MS);

  describe.runIf(findHc() !== null)("the scenario-daemon route (rig daemon start under the hermetic scaffold)", () => {
    const rigBin = path.resolve(HERE, "../../cli/dist/bin-wrapper.js");
    let core: HcScratch | undefined;
    let scaffold: HermeticScaffold | undefined;
    let daemon: ScenarioDaemon | undefined;
    afterEach(async () => {
      if (daemon) await daemon.stop().catch(() => { return; });
      else scaffold?.cleanup();
      core?.cleanup();
      daemon = undefined; scaffold = undefined; core = undefined;
    });

    it("binds loopback only: the bind plan is the test listener and names no tailnet address", async () => {
      scaffold = prepareHermeticEnv({ baseEnv: { HOME: process.env["HOME"], PATH: process.env["PATH"], TERM: "xterm" } });
      core = startHcScratch();
      Object.assign(scaffold.env, {
        HC_SESSION: core.session, XDG_RUNTIME_DIR: core.env["XDG_RUNTIME_DIR"], HC_SOCKET: core.socketPath,
        NODE_OPTIONS: `--import ${pathToFileURL(PRELOAD).href}`,
      });
      daemon = await spawnScenarioDaemon(scaffold, { rigBin });
      expect(fs.existsSync(path.join(scaffold.openrigHome, "terminal-token")), "workspaces-06u5: the daemon mints no terminal token").toBe(false);
      const health = (await (await fetch(`${daemon.baseUrl}/healthz`)).json()) as { bind?: { mode: string; hosts: string[] } };
      expect(health.bind?.mode).toBe("test");
      expect(health.bind?.hosts.filter((h) => !LOOPBACK(h))).toEqual([]);
    }, CEILING_MS);
  });
});

// ---- C. hand recipes in the repo pin the bind (workspaces-4bm) --------------------------------------------------------------
//
// A daemon a seat started BY HAND for a survey (a worktree build, a temp OPENRIG_HOME, its own port) listened on 100.76.25.39 too,
// without a token, and one was still doing so while this was written. Halves A and B cover test code; the hand path is the repo's
// runnable recipes. The instrument: every tracked file under docs/, scripts/, packages/*/scripts/ and the two developing-openrig skill
// trees, ending .sh .bash .mjs .js or .md; in Markdown only lines inside a fenced block; comment lines skipped; a line that starts a
// daemon (`rig daemon start`, `"$RIG_BIN" daemon start`, `daemon/dist/index.js`, or `"daemon", "start"`). A site is pinned when
// the last assignment of OPENRIG_TEST_LISTENER in code, on it or an earlier line of the same file, is exactly `loopback` (a
// comment, prose, a reference or another value is no pin; see scanRecipe). workspaces-06u5 moved the pin from OPENRIG_BIND_HOST.
// An unpinned site's file must be listed with its reason; a
// listed file that has no unpinned site fails too, so the list cannot go stale.

const RECIPE_ROOTS = ["docs", "scripts", ".claude/skills", ".agents/skills"];
const RECIPE_FILE = /\.(sh|bash|mjs|js|md)$/;
const STARTS_A_DAEMON = /(\brig daemon start\b|\$(?:RIG_BIN|\{RIG_BIN\})"? daemon start|daemon\/dist\/index\.js|["']daemon["'],\s*["']start["'])/;

/** Why each file whose daemon start is not pinned is right not to pin it. Release notes (docs/releases/) are history. */
const UNPINNED_BY_DESIGN: Record<string, string> = {
  "docs/reference/getting-started.md": "the user's own daemon: the product default applies (put to Jim through the CoS, workspaces-4bm)",
  "docs/reference/instance-layout.md": "a user's second real instance: the product default applies (as above)",
  "scripts/bootstrap-product-factory-vps.sh": "installs the product on a VPS for its operator: the product default applies",
  "scripts/build-testbed-image.test.mjs": "asserts the testbed script's text; starts nothing",
  "scripts/install.sh": "prints advice that names the command; starts nothing",
  "scripts/install.test.mjs": "asserts the installer's text; starts nothing",
  "scripts/vm-bootstrap/two-daemon-start.sh": "a VM preview whose daemons are reached on the VM's address on purpose",
};

interface RecipeSite { file: string; line: number; pinned: boolean }

function recipeSites(): RecipeSite[] {
  const tracked = (paths: string[]): string[] => {
    const r = spawnSyncGit(["ls-files", "-z", "--", ...paths]);
    return r.split("\0").filter(Boolean);
  };
  const files = [...tracked(RECIPE_ROOTS), ...tracked(["packages"]).filter((f) => /^packages\/[^/]+\/scripts\//.test(f))]
    .filter((f) => RECIPE_FILE.test(f));
  return files.flatMap((file) => scanRecipe(file, fs.readFileSync(path.join(REPO_ROOT, file), "utf8")));
}

/**
 * An assignment of OPENRIG_TEST_LISTENER in code: shell (`export X=v`, `X=v cmd`) or a JS env entry (`X: "v"`, `env.X = "v"`), with
 * the value as written. A reference (`$X`) is not an assignment. The value must be exactly `loopback` to pin.
 */
const PIN_ASSIGNMENT = /(?:^|[\s"'{,;(.])OPENRIG_TEST_LISTENER["']?\s*[:=]\s*(["']?)([^\s"'`;,})]*)\1/g;
const PIN_UNSET = /\bunset\s+(?:-v\s+)?OPENRIG_TEST_LISTENER\b/;
const PIN_VALUES = new Set(["loopback"]);

/**
 * The daemon starts in one recipe's text, each with whether OPENRIG_TEST_LISTENER was pinned to loopback on it or an earlier line.
 * Only code counts toward a pin: Markdown outside a fenced block, comment lines and trailing comments are not code. The last
 * assignment in code wins, so a later non-loopback value or an `unset` unpins.
 */
function scanRecipe(file: string, text: string): RecipeSite[] {
  const markdown = file.endsWith(".md");
  const trailingComment = /\.(mjs|js)$/.test(file) ? /\s\/\/.*$/ : /\s#.*$/;
  let fenced = false;
  let pinned = false;
  const sites: RecipeSite[] = [];
  text.split("\n").forEach((line, i) => {
    if (markdown && line.trimStart().startsWith("```")) { fenced = !fenced; return; }
    if ((markdown && !fenced) || /^\s*(#|\/\/)/.test(line)) return;
    const code = line.replace(trailingComment, "");
    const assigned = [...code.matchAll(PIN_ASSIGNMENT)].at(-1);
    if (assigned) pinned = PIN_VALUES.has(must(assigned[2]));
    if (PIN_UNSET.test(code)) pinned = false;
    if (STARTS_A_DAEMON.test(line)) sites.push({ file, line: i + 1, pinned });
  });
  return sites;
}

function spawnSyncGit(args: string[]): string {
  const r = spawnSync("git", ["-C", REPO_ROOT, ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

describe("C. a daemon started by hand from a repo recipe binds loopback, or its file says why not (workspaces-4bm)", () => {
  it("every recipe site is pinned to loopback or its file is listed with its reason, and the list is exact", () => {
    const sites = recipeSites();
    // Positive controls: the instrument finds the population, and the two recipes pinned by this unit read as pinned.
    expect(sites.length).toBeGreaterThanOrEqual(10);
    for (const file of ["packages/tui/scripts/crash-cart-e2e-runbook.md", "scripts/build-testbed-image.sh", "scripts/smoke-fresh-install.sh"]) {
      expect(sites.filter((s) => s.file === file).map((s) => s.pinned), file).toEqual([true]);
    }
    const unpinned = [...new Set(sites.filter((s) => !s.pinned && !s.file.startsWith("docs/releases/")).map((s) => s.file))].sort();
    expect(unpinned).toEqual(Object.keys(UNPINNED_BY_DESIGN).sort());
  });

  it("the instrument: a fenced start in Markdown counts, prose and comments do not, and a pin on an earlier line covers it", () => {
    expect(scanRecipe("a.md", "Run rig daemon start in prose.\n```bash\nrig daemon start\n```\n")).toEqual([{ file: "a.md", line: 3, pinned: false }]);
    expect(scanRecipe("b.sh", "# rig daemon start\nexport OPENRIG_TEST_LISTENER=loopback\nrig daemon start --port 1\n")).toEqual([{ file: "b.sh", line: 3, pinned: true }]);
    expect(scanRecipe("brace.sh", 'node "${RIG_BIN}" daemon start --port 1\n')).toEqual([{ file: "brace.sh", line: 1, pinned: false }]);
    expect(scanRecipe("plain.sh", 'node "$RIG_BIN" daemon start --port 1\n')).toEqual([{ file: "plain.sh", line: 1, pinned: false }]);
    expect(scanRecipe("c.mjs", "spawn(node, [bin, \"daemon\", \"start\"])\n")).toEqual([{ file: "c.mjs", line: 1, pinned: false }]);
    expect(scanRecipe("d.sh", "rig daemon start\nexport OPENRIG_TEST_LISTENER=loopback\n"), "a pin AFTER the start does not cover it").toEqual([{ file: "d.sh", line: 1, pinned: false }]);
  });

  // workspaces-4bm, verify-sec FAIL at e3a59ed73: any earlier line MENTIONING the variable counted as a pin, before comments and
  // prose were dropped, and the value was never read. A pin is a real assignment of 127.0.0.1 or ::1 in code; one row per form.
  const pinnedAt = (file: string, text: string): boolean[] => scanRecipe(file, text).map((s) => s.pinned);
  it.each<[string, string, string, boolean[]]>([
    ["a comment naming the pin", "x.sh", "# OPENRIG_TEST_LISTENER=loopback\nrig daemon start --port 1\n", [false]],
    ["a trailing comment naming the pin", "x.sh", "true # export OPENRIG_TEST_LISTENER=loopback\nrig daemon start --port 1\n", [false]],
    ["a JS comment naming the pin", "x.mjs", "// OPENRIG_TEST_LISTENER: \"loopback\"\nspawn(node, [bin, \"daemon\", \"start\"])\n", [false]],
    ["Markdown prose naming the pin", "x.md", "Set OPENRIG_TEST_LISTENER=loopback for safety.\n```bash\nrig daemon start --port 1\n```\n", [false]],
    ["a non-loopback value", "x.sh", "export OPENRIG_TEST_LISTENER=tailnet\nrig daemon start --port 1\n", [false]],
    ["a value that only starts like the pin", "x.sh", "export OPENRIG_TEST_LISTENER=loopbacks\nrig daemon start --port 1\n", [false]],
    ["a value taken from elsewhere", "x.sh", "export OPENRIG_TEST_LISTENER=\"$HOST\"\nrig daemon start --port 1\n", [false]],
    ["a reference, not an assignment", "x.sh", "echo \"$OPENRIG_TEST_LISTENER\"\nrig daemon start --port 1\n", [false]],
    ["a loopback pin later reassigned", "x.sh", "export OPENRIG_TEST_LISTENER=loopback\nexport OPENRIG_TEST_LISTENER=off\nrig daemon start\n", [false]],
    ["two assignments on one line, the last unsafe", "x.sh", "OPENRIG_TEST_LISTENER=loopback OPENRIG_TEST_LISTENER=tailnet rig daemon start\n", [false]],
    ["two assignments on one line, the last loopback", "x.sh", "OPENRIG_TEST_LISTENER=tailnet OPENRIG_TEST_LISTENER=loopback rig daemon start\n", [true]],
    ["a loopback pin later unset","x.sh", "export OPENRIG_TEST_LISTENER=loopback\nunset OPENRIG_TEST_LISTENER\nrig daemon start\n", [false]],
    ["an exported loopback assignment", "x.sh", "export OPENRIG_TEST_LISTENER=loopback\nrig daemon start --port 1\n", [true]],
    ["a quoted loopback assignment", "x.sh", "export OPENRIG_TEST_LISTENER=\"loopback\"\nrig daemon start --port 1\n", [true]],
    ["a single-quoted assignment", "x.sh", "export OPENRIG_TEST_LISTENER='loopback'\nrig daemon start --port 1\n", [true]],
    ["an inline assignment on the start itself", "x.sh", "OPENRIG_TEST_LISTENER=loopback rig daemon start --port 1\n", [true]],
    ["a fenced assignment in Markdown", "x.md", "```bash\nexport OPENRIG_TEST_LISTENER=loopback\nrig daemon start\n```\n", [true]],
    ["a JS env entry", "x.mjs", "const env = { OPENRIG_TEST_LISTENER: \"loopback\" };\nspawn(node, [bin, \"daemon\", \"start\"], { env })\n", [true]],
  ])("the pin: %s", (_form, file, text, expected) => {
    expect(pinnedAt(file, text)).toEqual(expected);
  });
});
