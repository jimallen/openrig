// workspaces-ar431: every daemon test that walks a package's src tree is in the census set, by a rule that cannot drift.
// A test that lists, greps, compiles or import-walks src changes its verdict when any source file changes, so owners and
// reviewers must run it at every hand-back; they run the set by name (CULTURE: every *census*.test.ts, every
// *-wiring.test.ts and fork-hexagonal-boundary.test.ts). This census, itself in that set, fails when a test outside it
// walks src. Instrument: helpers/source-walk-detector.ts over every file vitest collects (test/**/*.test.ts).
// Remedy for a failure: rename the file to <name>-census.test.ts (or move its walking cases into one).
// Threat line: in scope a test that reads packages/*/src by walking or listing it; out of scope tests that only import
// from src or read named src files, and renames or indirection written to evade the rule.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { HelperWalks, inCensusSet, testWalksSource } from "./helpers/source-walk-detector.js";
import { censusTimeout } from "./helpers/wait-timeout.js";

// ar431: the scan of all 2370 files costs 5.0 s run alone under vitest at 1-minute load 18.8 on 20 cores (f76b74b4e,
// 2026-12-13); its timeout is censusTimeout of that, not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(5_000) });

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const HELPERS = path.join(TEST_DIR, "helpers");

/** Every file vitest collects (vitest.config.ts: test/**\/*.test.ts), relative to test/. */
function testFiles(): string[] {
  return (readdirSync(TEST_DIR, { recursive: true }) as string[]).filter((f) => f.endsWith(".test.ts")).sort();
}

/** Detector verdict for an in-memory test placed in test/, reading helpers from an in-memory map first. */
function verdict(source: string, helpers: Record<string, string> = {}): { walks: boolean; forms: string[] } {
  const read = (file: string): string | undefined => {
    const name = path.relative(HELPERS, file);
    if (name in helpers) return helpers[name];
    try { return readFileSync(file, "utf8"); } catch { return undefined; }
  };
  const v = testWalksSource(path.join(TEST_DIR, "fixture.test.ts"), source, new HelperWalks(read));
  return { walks: v.walks, forms: v.sites.map((s) => s.form) };
}

describe("every daemon test that walks src is in the census set (workspaces-ar431)", () => {
  it("no test outside the set walks a src tree", () => {
    const files = testFiles();
    const helpers = new HelperWalks();
    const walkers = files.map((rel) => {
      const abs = path.join(TEST_DIR, rel);
      return { rel, inSet: inCensusSet(rel), verdict: testWalksSource(abs, readFileSync(abs, "utf8"), helpers) };
    }).filter((f) => f.verdict.walks);
    // Positive control: the population is the whole suite, and the scan finds the walkers already in the set.
    expect(files.length).toBeGreaterThan(2000);
    expect(walkers.filter((w) => w.inSet).map((w) => w.rel)).toEqual(expect.arrayContaining(["fork-hexagonal-boundary.test.ts", "layering-routes-census.test.ts", "timer-void-census.test.ts"]));
    const outside = walkers.filter((w) => !w.inSet).map((w) => `test/${w.rel}: ${w.verdict.sites.map((s) => s.via ?? `${s.form} at line ${String(s.line)}`).join(", ")}`);
    expect(outside, "walks src outside the census set: rename to <name>-census.test.ts").toEqual([]);
  });

  it("the set is named, so it cannot drift: census, -wiring and fork-hexagonal-boundary files are in it, others are not", () => {
    expect(inCensusSet("a-census.test.ts")).toBe(true);
    expect(inCensusSet("census-of-things.test.ts")).toBe(true);
    expect(inCensusSet("startup-wiring.test.ts")).toBe(true);
    expect(inCensusSet("fork-hexagonal-boundary.test.ts")).toBe(true);
    expect(inCensusSet("runtime-value-object.test.ts")).toBe(false); // its name before ar431 moved it into the set
    expect(inCensusSet("wiring-notes.test.ts")).toBe(false);
  });
});

describe("the detector finds each walking form (workspaces-ar431)", () => {
  it("a recursive readdir over a src path", () => {
    expect(verdict(`import { readdirSync } from "node:fs";
const SRC = new URL("../src", import.meta.url).pathname;
const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => files(dir + "/" + n));
it("x", () => { files(SRC); });`)).toEqual({ walks: true, forms: ["directory-listing"] });
  });

  it("readdirSync with recursive: true on a src literal", () => {
    expect(verdict(`import fs from "node:fs";
it("x", () => { fs.readdirSync(new URL("../src/domain", import.meta.url), { recursive: true }); });`).walks).toBe(true);
  });

  it("a loop over src roots and a callback passed by name", () => {
    expect(verdict(`import { readdirSync } from "node:fs";
const ROOTS = ["packages/daemon/src", "packages/cli/src"];
function filesIn(dir: string): string[] { return readdirSync(dir); }
it("x", () => { for (const root of ROOTS) filesIn(root); });`).walks).toBe(true);
    expect(verdict(`import { readdirSync } from "node:fs";
function filesIn(dir: string): string[] { return readdirSync(dir); }
it("x", () => { ["a/src", "a/test"].flatMap(filesIn); });`).walks).toBe(true);
  });

  it("git ls-files and git grep over src", () => {
    expect(verdict(`import { execFileSync } from "node:child_process";
it("x", () => { execFileSync("git", ["ls-files", "--", "packages/daemon/src"]); });`).forms).toEqual(["subprocess-listing"]);
    expect(verdict(`import { execFileSync } from "node:child_process";
it("x", () => { execFileSync("git", ["grep", "-n", "needle", "--", "src"]); });`).forms).toEqual(["subprocess-listing"]);
  });

  it("a compiler program from the daemon tsconfig, through a parameter and its locals", () => {
    expect(verdict(`import ts from "typescript";
function load(name: string): ts.Program {
  const configPath = "/repo/packages/daemon/" + name;
  const parsed = ts.parseJsonConfigFileContent(ts.readConfigFile(configPath, ts.sys.readFile).config, ts.sys, "/repo");
  return ts.createProgram(parsed.fileNames, parsed.options);
}
it("x", () => { load("tsconfig.json"); });`).forms).toEqual(["compiler-program", "compiler-program"]);
  });

  it("an import closure: a recursive read, and a worklist read", () => {
    expect(verdict(`import { readFileSync } from "node:fs";
const SRC = "../src";
const seen = new Set<string>();
const walk = (file: string): void => { if (seen.has(file)) return; seen.add(file); for (const m of readFileSync(file, "utf8").matchAll(/from "(.+)"/g)) walk(m[1]!); };
it("x", () => { walk(SRC + "/hc-surface.ts"); });`).forms).toEqual(["import-closure"]);
    expect(verdict(`import { readFileSync } from "node:fs";
it("x", () => {
  const queue = ["../src/entry.ts"];
  while (queue.length > 0) { const file = queue.pop()!; for (const m of readFileSync(file, "utf8").matchAll(/from "(.+)"/g)) queue.push(m[1]!); }
});`).forms).toEqual(["import-closure"]);
  });

  it("a local helper export that walks src on its own, or walks the src path it is passed", () => {
    const helper = `import { readdirSync } from "node:fs";
export const DOMAIN_DIR = "src/domain";
export function filesUnder(dir: string): string[] { return readdirSync(dir); }
export function domainFiles(): string[] { return filesUnder(DOMAIN_DIR); }
export function unrelated(): number { return 1; }`;
    expect(verdict(`import { domainFiles } from "./helpers/walker.js";
it("x", () => { domainFiles(); });`, { "walker.ts": helper })).toEqual({ walks: true, forms: ["helper"] });
    expect(verdict(`import { filesUnder } from "./helpers/walker.js";
it("x", () => { filesUnder("packages/cli/src"); });`, { "walker.ts": helper }).walks).toBe(true);
    expect(verdict(`import { filesUnder, unrelated } from "./helpers/walker.js";
it("x", () => { filesUnder("/tmp/fixture"); unrelated(); });`, { "walker.ts": helper }).walks).toBe(false);
  });
});

describe("the detector leaves alone what is out of scope (workspaces-ar431)", () => {
  it("importing from src, mocking a src module, and reading a named src file", () => {
    expect(verdict(`import { readFileSync } from "node:fs";
import { thing } from "../src/domain/thing.js";
vi.mock("../src/adapters/tmux.js");
it("x", async () => { await import("../src/startup.js"); readFileSync(new URL("../src/routes/bundles.ts", import.meta.url), "utf8"); thing(); });`).walks).toBe(false);
    // A module specifier names a module, not a tree: a binding initialised by import() does not carry src into a listing.
    expect(verdict(`import fs from "node:fs";
it("x", async () => { const mod = await import("../src/startup.js"); fs.readdirSync(mod.dataDir); });`).walks).toBe(false);
  });

  it("listing a temp directory while the file also names src elsewhere", () => {
    expect(verdict(`import fs from "node:fs";
import os from "node:os";
const ROUTE = new URL("../src/routes/x.ts", import.meta.url);
it("x", () => { const tmp = fs.mkdtempSync(os.tmpdir() + "/t-"); expect(fs.readdirSync(tmp)).toEqual([]); fs.readFileSync(ROUTE); });`).walks).toBe(false);
  });

  it("a binding named like a src-carrying one in another scope does not carry it", () => {
    expect(verdict(`import fs from "node:fs";
it("a", () => { const dir = "packages/daemon/src"; void dir; });
it("b", () => { const dir = fs.mkdtempSync("/tmp/t-"); fs.readdirSync(dir); });`).walks).toBe(false);
  });

  it("a non-recursive read and a loop that reads without pushing work", () => {
    expect(verdict(`import { readFileSync } from "node:fs";
const read = (file: string): string => readFileSync(file, "utf8");
it("x", () => { for (const f of ["../src/a.ts", "../src/b.ts"]) { let i = 0; while (i < 1) { read(f); i += 1; } } });`).walks).toBe(false);
  });
});
