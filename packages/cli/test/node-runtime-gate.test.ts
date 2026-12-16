// workspaces-o9o.180: the Node-major and native-SQLite check runs in the CLI itself, since npm 11 (Node 24 and 26) skips the
// postinstall on a global registry install. Unit rows drive the gate's decisions; the process rows run the real CLI entry
// (src/index.ts under tsx) with process.version spoofed by a preload, or with better-sqlite3 made to fail by NODE_OPTIONS.
import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { nodeRuntimeGate, readRuntimeRecord, RUNTIME_CHECK_RECORD, writeRuntimeRecord, type NodeRuntimeGateDeps } from "../src/node-runtime-gate.js";
import { must } from "./helpers/must.js";

function deps(over: Partial<NodeRuntimeGateDeps> = {}) {
  const calls = { load: 0, open: 0, written: [] as string[], errors: [] as string[] };
  const d: NodeRuntimeGateDeps = {
    nodeVersion: "v22.1.0", cliVersion: "9.9.9", argv: ["node", "rig", "ps"],
    readRecord: () => null,
    writeRecord: (t) => { calls.written.push(t); },
    canWriteRecord: () => true,
    loadNativeAddon: () => { calls.load++; },
    openNativeDatabase: () => { calls.open++; return { ok: true }; },
    err: (t) => { calls.errors.push(t); },
    ...over,
  };
  return { d, calls };
}

describe("nodeRuntimeGate", () => {
  it("a supported Node passes silently: the first run opens a database and records it; a recorded run touches no native code", () => {
    const first = deps();
    expect(nodeRuntimeGate(first.d)).toEqual({ proceed: true });
    expect(first.calls).toMatchObject({ load: 1, open: 1, errors: [] });
    expect(first.calls.written).toEqual([`${JSON.stringify({ passed: "9.9.9 v22.1.0" })}\n`]);
    const recorded = must(first.calls.written[0], "written runtime record");
    const again = deps({ readRecord: () => recorded });
    expect(nodeRuntimeGate(again.d)).toEqual({ proceed: true });
    expect(again.calls).toMatchObject({ load: 0, open: 0, written: [], errors: [] });
  });

  it.each([["destroy", "--state"], ["--", "destroy", "--state"]])("destroy checks native compatibility without recording it: %s", (...args) => {
    const { d, calls } = deps({ argv: ["node", "rig", ...args] });
    expect(nodeRuntimeGate(d)).toEqual({ proceed: true });
    expect(calls).toMatchObject({ load: 1, open: 1, written: [] });
  });

  it("an ambiguous home runs the native check without writing the runtime record", () => {
    const { d, calls } = deps({ canWriteRecord: () => false, argv: ["node", "rig", "daemon", "start"] });
    expect(nodeRuntimeGate(d)).toEqual({ proceed: true });
    expect(calls).toMatchObject({ load: 1, open: 1, written: [] });
  });

  it("an unknowable home cannot cause the runtime record to be written", () => {
    const { d, calls } = deps({ canWriteRecord: () => { throw new Error("unknown home"); } });
    expect(nodeRuntimeGate(d)).toEqual({ proceed: true });
    expect(calls.written).toEqual([]);
  });

  it("a different command with destroy as an argument still records the check", () => {
    const { d, calls } = deps({ argv: ["node", "rig", "ps", "destroy"] });
    expect(nodeRuntimeGate(d)).toEqual({ proceed: true });
    expect(calls.written).toHaveLength(1);
  });

  it("another CLI version or another Node version checks again", () => {
    const record = `${JSON.stringify({ passed: "9.9.8 v22.1.0" })}\n`;
    expect(deps({ readRecord: () => record }).calls.open).toBe(0);
    const other = deps({ readRecord: () => record });
    nodeRuntimeGate(other.d);
    expect(other.calls.open).toBe(1);
  });

  it.each(["v20.11.0", "v23.1.0", "v25.0.0"])("Node %s is refused (exit 1), named with the supported range, and no native code runs", (version) => {
    const { d, calls } = deps({ nodeVersion: version });
    expect(nodeRuntimeGate(d)).toEqual({ proceed: false, exitCode: 1 });
    expect(calls.errors.join("\n")).toContain(version);
    expect(calls.errors.join("\n")).toMatch(/22, 24 (or|and) 26/);
    expect(calls).toMatchObject({ load: 0, open: 0, written: [] });
  });

  it.each([["doctor"], ["--version"], ["-V"], ["--help"], ["help"]])("rig %s still runs on a refused Node, after the message", (arg) => {
    const { d, calls } = deps({ nodeVersion: "v20.11.0", argv: ["node", "rig", arg] });
    expect(nodeRuntimeGate(d)).toEqual({ proceed: true });
    expect(calls.errors.join("\n")).toContain("v20.11.0");
  });

  it("an untested even major is warned about once, on the first run, and recorded", () => {
    const { d, calls } = deps({ nodeVersion: "v28.0.0" });
    expect(nodeRuntimeGate(d)).toEqual({ proceed: true });
    expect(calls.errors.join("\n")).toContain("untested");
    expect(calls.written).toHaveLength(1);
  });

  it("a binding that will not open refuses (exit 1) with the rebuild fix, and records nothing", () => {
    const { d, calls } = deps({ openNativeDatabase: () => ({ ok: false, detail: "database open was killed by SIGSEGV" }) });
    expect(nodeRuntimeGate(d)).toEqual({ proceed: false, exitCode: 1 });
    expect(calls.errors.join("\n")).toContain("npm rebuild better-sqlite3");
    expect(calls.errors.join("\n")).toContain("SIGSEGV");
    expect(calls.written).toEqual([]);
    const load = deps({ loadNativeAddon: () => { throw new Error("was compiled against a different Node.js version using NODE_MODULE_VERSION 108"); } });
    expect(nodeRuntimeGate(load.d)).toEqual({ proceed: false, exitCode: 1 });
    expect(load.calls.errors.join("\n")).toContain("does not match this Node");
  });

  it("a record it cannot write or read only means the check runs again", () => {
    const unwritable = deps({ writeRecord: () => { throw new Error("EACCES"); } });
    expect(nodeRuntimeGate(unwritable.d)).toEqual({ proceed: true });
    const garbage = deps({ readRecord: () => "{not json" });
    expect(nodeRuntimeGate(garbage.d)).toEqual({ proceed: true });
    expect(garbage.calls.open).toBe(1);
  });
});

// verify-sec2 review of o9o.180: the record is this user's own file, read under the credential-file rule (o9o.151: ours, not a link,
// no group or other access, a size cap; anything unsafe is a cache miss, so the native check runs again) and written 0600 without
// ever following a link (a link at the path means nothing is recorded).
describe("the runtime check record is read and written as this user's own file", () => {
  let root = "";
  afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }); root = ""; });
  const dir = () => { root = mkdtempSync(join(tmpdir(), "o9o180-record-")); return root; };
  const valid = `${JSON.stringify({ passed: "9.9.9 v22.1.0" })}\n`;
  const gateWith = (file: string) => deps({ readRecord: () => readRuntimeRecord(file), writeRecord: (t) => { writeRuntimeRecord(file, t); } });

  it("a symlink to a valid record is not trusted: the native check runs, and nothing is written through the link", () => {
    const d = dir();
    const elsewhere = join(d, "elsewhere.json");
    writeFileSync(elsewhere, valid, { mode: 0o600 });
    const file = join(d, RUNTIME_CHECK_RECORD);
    symlinkSync(elsewhere, file);
    expect(readRuntimeRecord(file)).toBeNull();
    const run = gateWith(file);
    expect(nodeRuntimeGate(run.d)).toEqual({ proceed: true });
    expect(run.calls.open).toBe(1);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(readFileSync(elsewhere, "utf8")).toBe(valid);
  });

  it("a dangling symlink at the path is not written through: its target is never created", () => {
    const d = dir();
    const target = join(d, "planted.json");
    const file = join(d, RUNTIME_CHECK_RECORD);
    symlinkSync(target, file);
    writeRuntimeRecord(file, valid);
    expect(existsSync(target)).toBe(false);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
  });

  it("a record others can read or write is a cache miss; an oversized one too", () => {
    const d = dir();
    const file = join(d, RUNTIME_CHECK_RECORD);
    writeFileSync(file, valid);
    chmodSync(file, 0o664);
    expect(readRuntimeRecord(file)).toBeNull();
    writeFileSync(file, `${valid}${" ".repeat(8192)}`);
    chmodSync(file, 0o600);
    expect(readRuntimeRecord(file)).toBeNull();
  });

  it("positive control: the record is written 0600, replacing an older 0664 one, and is read back", () => {
    const d = dir();
    const file = join(d, "home", RUNTIME_CHECK_RECORD);
    mkdirSync(join(d, "home"));
    writeFileSync(file, "old", { mode: 0o664 });
    chmodSync(file, 0o664);
    writeRuntimeRecord(file, valid);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readRuntimeRecord(file)).toBe(valid);
    expect(readdirSync(join(d, "home"))).toEqual([RUNTIME_CHECK_RECORD]);  // no temporary file left behind
    const run = gateWith(file);
    expect(nodeRuntimeGate(run.d)).toEqual({ proceed: true });
    expect(run.calls.open).toBe(0);
  });
});

describe("nothing loads the binding before the gate", () => {
  // A static runtime import of better-sqlite3 anywhere in the entry's graph loads the binding at import, before the gate, so a
  // binding built for another Node crashes the CLI with a raw stack. Only src/sqlite-binding.ts loads it, on first use.
  it("no CLI source file imports better-sqlite3 at runtime (type-only imports are fine)", () => {
    const SRC = fileURLToPath(new URL("../src/", import.meta.url));
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? files(join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [join(dir, e.name)] : []);
    const all = files(SRC);
    expect(all.length).toBeGreaterThan(100);
    const STATIC = /^\s*import\s+(?!type\b)[^;]*?\bfrom\s+["']better-sqlite3["']/m;
    expect(all.filter((f) => STATIC.test(readFileSync(f, "utf8"))).map((f) => f.slice(SRC.length))).toEqual([]);
  });
});

describe("the public bin wrapper runs the gate before the front door and the program", () => {
  // run() imports <package>/dist/index.js beside the invoked bin: a fake package records which of its exports are called.
  const roots: string[] = [];
  afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
  async function runWith(gatePasses: boolean): Promise<string[]> {
    const root = mkdtempSync(join(tmpdir(), "o9o180-bin-"));
    roots.push(root);
    mkdirSync(join(root, "bin"));
    mkdirSync(join(root, "dist"));
    writeFileSync(join(root, "bin", "rig"), "");
    writeFileSync(join(root, "dist", "index.js"), [
      "const calls = (globalThis.__o9o180Calls ??= []);",
      `export async function checkNodeRuntime() { calls.push("gate"); return ${String(gatePasses)}; }`,
      "export async function runFrontDoor() { calls.push('frontDoor'); return false; }",
      "export function createProgram() { calls.push('createProgram'); return {}; }",
      "export async function runProgram() { calls.push('runProgram'); return 0; }",
    ].join("\n"));
    const calls: string[] = [];
    (globalThis as { __o9o180Calls?: string[] }).__o9o180Calls = calls;
    const { run } = await import("../src/bin-wrapper.js");
    await run(["node", join(root, "bin", "rig"), "ps"]);
    return calls;
  }
  it("a refused gate stops the wrapper before the front door or any command", async () => {
    expect(await runWith(false)).toEqual(["gate"]);
  });
  it("a passed gate goes on to the front door and the program", async () => {
    expect(await runWith(true)).toEqual(["gate", "frontDoor", "createProgram", "runProgram"]);
  });
});

describe("the real CLI entry (src/index.ts) on an unsupported or broken Node", () => {
  const CLI = fileURLToPath(new URL("../src/index.ts", import.meta.url));
  const roots: string[] = [];
  afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
  const scratch = () => {
    const root = mkdtempSync(join(tmpdir(), "o9o180-"));
    roots.push(root);
    writeFileSync(join(root, "spoof.mjs"), "Object.defineProperty(process, 'version', { value: process.env.O9O180_NODE_VERSION, configurable: true });\n");
    writeFileSync(join(root, "break-sqlite.cjs"), [
      "const Module = require('node:module');",
      "const load = Module._load;",
      "Module._load = function (request, ...rest) {",
      "  if (request === 'better-sqlite3' || /better-sqlite3/.test(String(request))) throw new Error('was compiled against a different Node.js version using NODE_MODULE_VERSION 108');",
      "  return load.call(this, request, ...rest);",
      "};",
    ].join("\n"));
    return root;
  };
  // workspaces-wa9q: each process row spawns the real CLI entry synchronously, and the helper already bounds ONE spawn at SPAWN_BOUND_MS. The vitest default (20 s) was shorter than that
  // bound, and a row with two spawns needs two of them: under a full-suite load a spawn takes 10 s or more (tsx compiling the CLI), so "Node 20 and an odd major" (two spawns) ended on the
  // test timeout though nothing was wrong (measured at load ~19: timed out at 20000 ms, passes 23/23 alone). A row's timeout is its spawns x the spawn bound, plus the file work around them.
  const SPAWN_BOUND_MS = 60_000;
  const rowTimeoutMs = (spawns: number): number => spawns * SPAWN_BOUND_MS + 15_000;
  // OPENRIG_URL names a port nothing listens on: a command the gate lets through must never reach a real daemon.
  const run = (root: string, args: string[], extraEnv: Record<string, string> = {}, preload: string[] = []) => spawnSync(
    process.execPath, ["--import", "tsx", ...preload, CLI, ...args],
    { encoding: "utf8", timeout: SPAWN_BOUND_MS, env: { PATH: process.env["PATH"], HOME: join(root, "home"), OPENRIG_HOME: join(root, "openrig"), OPENRIG_URL: "http://127.0.0.1:1", ...extraEnv, TSX_DISABLE_CACHE: "1" } },
  );

  it("the real CLI entry does not populate the shared TypeScript cache", () => {
    const root = scratch();
    const result = run(root, ["--help"], { TMPDIR: root });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Usage:");
    expect(readdirSync(root).filter((entry) => entry.startsWith("tsx-"))).toEqual([]);
  }, rowTimeoutMs(1));

  it.each(["home alias", "home alias after --", "missing lexical tail"])("a refused destroy leaves the private home and target tree untouched: %s", (kind) => {
    const root = scratch();
    const home = join(root, "home");
    const harmless = join(root, "harmless");
    mkdirSync(join(home, "sub"), { recursive: true });
    mkdirSync(harmless);
    writeFileSync(join(home, "sentinel"), "keep");
    const link = join(harmless, "link");
    symlinkSync(kind.startsWith("home alias") ? home : join(home, "sub"), link);
    const openrigHome = kind.startsWith("home alias") ? link : `${link}/../newstate/x`;
    const beforeHome = readdirSync(home).sort();
    const beforeHarmless = readdirSync(harmless).sort();
    const args = ["destroy", "--state", "--yes", "--confirm", "destroy-openrig-state"];
    const result = run(root, kind === "home alias after --" ? ["--", ...args] : args, { OPENRIG_HOME: openrigHome });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr + result.stdout).toBe(1);
    expect(result.stderr + result.stdout).toContain(kind === "home alias after --" ? "too many arguments for 'destroy'" : "rig destroy refuses");
    expect(readdirSync(home).sort()).toEqual(beforeHome);
    expect(readdirSync(join(home, "sub"))).toEqual([]);
    expect(readdirSync(harmless).sort()).toEqual(beforeHarmless);
    expect(readFileSync(join(home, "sentinel"), "utf8")).toBe("keep");
    expect(existsSync(join(home, "cli-runtime-check.json"))).toBe(false);
    expect(existsSync(join(harmless, "newstate"))).toBe(false);
  }, rowTimeoutMs(1));

  it("Node 20 and an odd major: any command exits 1 naming the version and the supported range", () => {
    const root = scratch();
    for (const version of ["v20.11.0", "v23.1.0"]) {
      const r = run(root, ["ps", "--json"], { O9O180_NODE_VERSION: version }, ["--import", join(root, "spoof.mjs")]);
      expect(r.status, r.stderr).toBe(1);
      expect(r.stderr).toContain(version);
      expect(r.stderr).toMatch(/22, 24 (or|and) 26/);
      // Refused, not warned: the command itself never ran (with the gate passed, ps reaches the dead daemon URL and says so).
      expect(r.stderr + r.stdout).not.toContain("Daemon did not respond");
    }
  }, rowTimeoutMs(2));

  it("a binding that will not load: the first run exits 1 with the rebuild fix and records nothing", () => {
    const root = scratch();
    const r = run(root, ["ps", "--json"], { NODE_OPTIONS: `--require ${join(root, "break-sqlite.cjs")}` });
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr).toContain("npm rebuild better-sqlite3");
    expect(existsSync(join(root, "openrig", RUNTIME_CHECK_RECORD))).toBe(false);
  }, rowTimeoutMs(1));

  it("positive control: this Node passes, and the first run records (cli version, Node version)", () => {
    const root = scratch();
    const r = run(root, ["--version"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).not.toMatch(/requires Node|not support/);
    expect((JSON.parse(readFileSync(join(root, "openrig", RUNTIME_CHECK_RECORD), "utf8")) as { passed: string[] }).passed).toContain(process.version);
  }, rowTimeoutMs(1));
});
