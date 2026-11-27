// workspaces-egy6.1.1 (egy6.1 S7): the domain asks for host facts (the OpenRig home, a path under it, the shared-docs root) through its HostEnvironment port,
// never by importing openrig-compat, whose helpers read process.env and the file system on the domain's behalf. This census fails when any file under
// src/domain imports that module again, statically or by import(). The predicate is positional (every import specifier whose last segment is
// openrig-compat, in every domain file), not a list of the files that did, so a new importer is caught without a table edit. The population total is
// asserted, so a wrong directory or a wrong pattern cannot read as a clean zero.

import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

const SRC = join(import.meta.dirname, "..", "src");
const DOMAIN = join(SRC, "domain");

/** TypeScript's own source extensions: the set the compiler takes from `include: ["src"]` (tsconfig.json; allowJs is off). */
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"];

/** Every file under the directory, of any kind: the census reads them all, so a file of a kind it does not know is a failure and not a silent skip. */
function allFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...allFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}
const isSource = (file: string): boolean => SOURCE_EXTENSIONS.some((e) => file.endsWith(e));

/** The text with comments blanked (same length), so a mention of the module in prose is not read as an import. Strings are kept: a specifier is one. */
function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, (m) => " ".repeat(m.length)).replace(/(^|[^:])\/\/[^\n]*/g, (m, p: string) => p + " ".repeat(m.length - p.length));
}

/** Every module specifier a file names: `from "x"`, a bare `import "x"`, `import("x")` and `require("x")`. */
function specifiers(text: string): string[] {
  const code = withoutComments(text);
  const found: string[] = [];
  const patterns = [/\bfrom\s*["']([^"']+)["']/g, /\bimport\s*["']([^"']+)["']/g, /\bimport\s*\(\s*["']([^"']+)["']\s*[,)]/g, /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g];
  for (const re of patterns) for (const m of code.matchAll(re)) found.push(m[1] as string);
  return found;
}

/** Loads whose specifier the census cannot read: an `import(` or `require(` whose argument is not one string literal (a variable, a concatenation, a template), and any
 *  createRequire (it builds a loader the census cannot follow). Each is a way to reach openrig-compat unseen, so each fails. */
function unreadableLoads(text: string): string[] {
  const code = withoutComments(text);
  const out: string[] = [];
  for (const m of code.matchAll(/\b(import|require)\s*\(/g)) {
    const rest = code.slice((m.index ?? 0) + m[0].length);
    const literal = m[1] === "import" ? /^\s*["'][^"'\n]+["']\s*[,)]/ : /^\s*["'][^"'\n]+["']\s*\)/;
    if (!literal.test(rest)) out.push(`${m[1]}( ${rest.slice(0, 40).replace(/\s+/g, " ")}`);
  }
  for (const m of code.matchAll(/\bcreateRequire\b/g)) out.push(`createRequire at ${m.index}`);
  return out;
}

/** The relative specifiers of a file that do not resolve to a file on disk (`.js` names its `.ts`/`.tsx`/`.mts`/`.cts` source; a bare `./x` or a directory is tried too). */
function unresolvedRelative(file: string, text: string): string[] {
  const miss: string[] = [];
  for (const spec of specifiers(text)) {
    if (!spec.startsWith(".")) continue;
    const base = join(dirname(file), spec);
    const stem = base.replace(/\.(js|mjs|cjs)$/, "");
    const tries = [base, ...SOURCE_EXTENSIONS.map((e) => stem + e), ...SOURCE_EXTENSIONS.map((e) => join(base, "index" + e))];
    if (!tries.some((t) => existsSync(t) && statSync(t).isFile())) miss.push(spec);
  }
  return miss;
}

// A specifier is judged by the FILE it resolves to, never by its name: a package alias (`@openrig/daemon/compat` through the daemon's `exports` map) lands on the same
// module as `../openrig-compat.js`. The workspace is the repository root holding packages/*/package.json; a bare specifier of a package outside it is out of scope.
const REAL_WORKSPACE = join(import.meta.dirname, "..", "..", "..");
const compatFileOf = (workspace: string): string => join(workspace, "packages", "daemon", "src", "openrig-compat.ts");

function workspacePackage(workspace: string, name: string): { dir: string; exports: unknown } | null {
  const packages = join(workspace, "packages");
  if (!existsSync(packages)) return null;
  for (const entry of readdirSync(packages, { withFileTypes: true })) {
    const manifest = join(packages, entry.name, "package.json");
    if (!entry.isDirectory() || !existsSync(manifest)) continue;
    const json = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string; exports?: unknown };
    if (json.name === name) return { dir: join(packages, entry.name), exports: json.exports };
  }
  return null;
}

/** The file an exports entry names: a string, the first usable of an array, or a conditions object (import, default, require, node; never `types`). */
function exportTarget(entry: unknown): string | null {
  if (typeof entry === "string") return entry;
  if (Array.isArray(entry)) { for (const e of entry) { const t = exportTarget(e); if (t) return t; } return null; }
  if (entry && typeof entry === "object") {
    for (const key of ["import", "default", "require", "node"]) { if (key in entry) { const t = exportTarget((entry as Record<string, unknown>)[key]); if (t) return t; } }
  }
  return null;
}

/** The exports entry for a subpath ("." or "./x"): an exact key, else a `*` pattern key. */
function subpathTarget(exportsField: unknown, subpath: string): string | null {
  if (typeof exportsField === "string" || Array.isArray(exportsField)) return subpath === "." ? exportTarget(exportsField) : null;
  if (!exportsField || typeof exportsField !== "object") return null;
  const map = exportsField as Record<string, unknown>;
  if (!Object.keys(map).some((k) => k.startsWith("."))) return subpath === "." ? exportTarget(map) : null; // a bare conditions object
  if (subpath in map) return exportTarget(map[subpath]);
  for (const [key, entry] of Object.entries(map)) {
    const star = key.indexOf("*");
    if (star < 0) continue;
    const [prefix, suffix] = [key.slice(0, star), key.slice(star + 1)];
    if (subpath.startsWith(prefix) && subpath.endsWith(suffix) && subpath.length >= key.length - 1) {
      const target = exportTarget(entry);
      return target ? target.replace("*", subpath.slice(prefix.length, subpath.length - suffix.length)) : null;
    }
  }
  return null;
}

/** The source file of a built target: `./dist/x.js` is `src/x` with a TypeScript extension (rootDir src, outDir dist). */
function sourceOfTarget(packageDir: string, target: string): string | null {
  const relativeTarget = target.replace(/^\.\//, "");
  const inSrc = relativeTarget.startsWith("dist/") ? "src/" + relativeTarget.slice("dist/".length) : relativeTarget;
  const stem = join(packageDir, inSrc).replace(/\.(js|mjs|cjs)$/, "");
  const found = [join(packageDir, inSrc), ...SOURCE_EXTENSIONS.map((e) => stem + e), ...SOURCE_EXTENSIONS.map((e) => join(stem, "index" + e))].find((t) => existsSync(t) && statSync(t).isFile());
  return found ?? null;
}

/** The file a literal specifier resolves to: a relative one by the compiler's rule, an `@openrig/*` one through that workspace package's exports map. Null: it resolves
 *  to nothing, or it names a package outside the workspace (out of scope). */
function resolveSpecifier(spec: string, file: string, workspace: string): string | null {
  if (spec.startsWith(".")) {
    const base = join(dirname(file), spec);
    const stem = base.replace(/\.(js|mjs|cjs)$/, "");
    return [base, ...SOURCE_EXTENSIONS.map((e) => stem + e), ...SOURCE_EXTENSIONS.map((e) => join(base, "index" + e))].find((t) => existsSync(t) && statSync(t).isFile()) ?? null;
  }
  const match = /^(@openrig\/[^/]+)(\/.*)?$/.exec(spec);
  if (!match) return null;
  const pkg = workspacePackage(workspace, match[1] as string);
  if (!pkg) return null;
  const target = subpathTarget(pkg.exports, match[2] ? "." + match[2] : ".");
  return target ? sourceOfTarget(pkg.dir, target) : null;
}

/** The specifiers of a file that land on openrig-compat, by resolved file. */
function reachesCompat(file: string, text: string, workspace: string): string[] {
  return specifiers(text).filter((spec) => resolveSpecifier(spec, file, workspace) === compatFileOf(workspace));
}

/** `@openrig/*` specifiers that resolve to no file: the census cannot judge them, so they fail (a bare specifier of another package stays out of scope). */
function unresolvedWorkspace(file: string, text: string, workspace: string): string[] {
  return specifiers(text).filter((spec) => spec.startsWith("@openrig/") && resolveSpecifier(spec, file, workspace) === null);
}

describe("no domain file imports openrig-compat (workspaces-egy6.1.1)", () => {
  const everything = allFiles(DOMAIN);
  const files = everything.filter(isSource);

  it("counts the population it filtered, so a clean zero is not a wrong filter", () => {
    // 200+ domain files at the base; the floor is far below it and far above an empty or mistaken directory.
    expect(files.length, `src/domain files scanned: ${files.length}`).toBeGreaterThan(150);
  });

  it("every file under src/domain is TypeScript source the census reads (a file of another kind fails, never skipped)", () => {
    expect(everything.filter((f) => !isSource(f)).map((f) => relative(SRC, f)), `${everything.length} files, ${files.length} source`).toEqual([]);
  });

  // The one computed load that predates this census: skill-mirror-drift loads the repository's own mirror script by a path it computes at run time (a file outside src,
  // never openrig-compat). It is allowed by file and exact text; anything else computed fails, and an entry that no longer matches fails too, so the list cannot go stale.
  const ALLOWED_COMPUTED_LOADS = [{ file: "domain/skill-mirror-drift.ts", load: "import( pathToFileURL(scriptPath).href)" }];
  const computedLoads = files.flatMap((f) => unreadableLoads(readFileSync(f, "utf8")).map((l) => ({ file: relative(SRC, f), load: l })));

  it("no domain file loads a module the census cannot read: no computed import() or require(), no createRequire", () => {
    const bad = computedLoads.filter((l) => !ALLOWED_COMPUTED_LOADS.some((a) => a.file === l.file && l.load.startsWith(a.load))).map((l) => `${l.file}: ${l.load}`);
    expect(bad, `${computedLoads.length} computed loads found, ${ALLOWED_COMPUTED_LOADS.length} allowed`).toEqual([]);
  });

  it("every allowed computed load is still there", () => {
    expect(ALLOWED_COMPUTED_LOADS.filter((a) => !computedLoads.some((l) => l.file === a.file && l.load.startsWith(a.load)))).toEqual([]);
  });

  it("every relative specifier in the domain resolves to a source file", () => {
    const bad = files.flatMap((f) => unresolvedRelative(f, readFileSync(f, "utf8")).map((l) => `${relative(SRC, f)}: ${l}`));
    expect(bad).toEqual([]);
  });

  it("positive controls: the unreadable-load and unresolved-specifier predicates fire, and stay quiet on literal loads", () => {
    for (const src of ['const m = await import(spec);', 'const spec = "../openrig-compat.js"; await import(spec);', 'await import("../open" + "rig-compat.js");', "await import(`../openrig-compat.js`);", 'const r = require(name);', 'const r = createRequire(import.meta.url);'])
      expect(unreadableLoads(src), src).not.toEqual([]);
    for (const src of ['await import("./a.js");', 'await import("./a.js", { with: { type: "json" } });', 'const r = require("./a.js");', 'import { x } from "./a.js";', '// await import(spec);'])
      expect(unreadableLoads(src), src).toEqual([]);
    expect(unresolvedRelative(join(DOMAIN, "x.ts"), 'import { y } from "./no-such-file.js";')).toEqual(["./no-such-file.js"]);
    expect(unresolvedRelative(join(DOMAIN, "x.ts"), 'import { y } from "./host-environment.js";')).toEqual([]);
    expect(["a.ts", "a.tsx", "a.mts", "a.cts"].every(isSource) && !isSource("a.js") && !isSource("a.json")).toBe(true);
  });

  it("positive control: the predicate finds the import in a file outside the domain that is known to have it", () => {
    const outsideFile = join(SRC, "routes", "hosts.ts");
    expect(reachesCompat(outsideFile, readFileSync(outsideFile, "utf8"), REAL_WORKSPACE).length).toBeGreaterThan(0);
    const inDomain = join(DOMAIN, "x.ts");
    expect(reachesCompat(inDomain, 'import { x } from "../openrig-compat.js";\nconst m = await import("../openrig-compat.js");', REAL_WORKSPACE)).toHaveLength(2);
    expect(reachesCompat(inDomain, '// import { x } from "../openrig-compat.js";\n/* from "./openrig-compat.js" */', REAL_WORKSPACE)).toHaveLength(0);
    // Judged by file: another module that merely ends in the same name is not the compat module.
    expect(reachesCompat(inDomain, 'import { x } from "./host-environment.js";', REAL_WORKSPACE)).toHaveLength(0);
  });

  it("every @openrig/* specifier in the domain resolves to a file (the census cannot judge one that does not)", () => {
    const all = files.flatMap((f) => specifiers(readFileSync(f, "utf8")).filter((spec) => spec.startsWith("@openrig/")));
    const bad = files.flatMap((f) => unresolvedWorkspace(f, readFileSync(f, "utf8"), REAL_WORKSPACE).map((l) => `${relative(SRC, f)}: ${l}`));
    expect(bad, `${all.length} @openrig/* specifiers in ${files.length} domain files`).toEqual([]);
  });

  describe("a package alias that resolves to openrig-compat is caught by the file it lands on (fixture workspace, not the real package.json)", () => {
    const fixture = mkdtempSync(join(tmpdir(), "compat-census-"));
    const daemon = join(fixture, "packages", "daemon");
    mkdirSync(join(daemon, "src", "domain"), { recursive: true });
    mkdirSync(join(fixture, "packages", "other"), { recursive: true });
    writeFileSync(join(daemon, "package.json"), JSON.stringify({ name: "@openrig/daemon", exports: {
      "./compat": { types: "./dist/openrig-compat.d.ts", import: "./dist/openrig-compat.js" },
      "./compat-string": "./dist/openrig-compat.js",
      "./compat-array": [{ types: "./x.d.ts" }, "./dist/openrig-compat.js"],
      "./pattern/*": "./dist/*.js",
      "./benign": "./dist/benign.js",
    } }));
    writeFileSync(join(daemon, "src", "openrig-compat.ts"), "export const x = 1;\n");
    writeFileSync(join(daemon, "src", "benign.ts"), "export const y = 1;\n");
    writeFileSync(join(fixture, "packages", "other", "package.json"), JSON.stringify({ name: "@openrig/other", exports: { ".": "./dist/index.js" } }));
    const file = join(daemon, "src", "domain", "x.ts");
    const reaches = (text: string) => reachesCompat(file, text, fixture);
    afterAll(() => rmSync(fixture, { recursive: true, force: true }));

    it("a static import, a dynamic import and a re-export through each exports form land on the compat module", () => {
      expect(reaches('import { a } from "@openrig/daemon/compat";')).toHaveLength(1);
      expect(reaches('const m = await import("@openrig/daemon/compat");')).toHaveLength(1);
      expect(reaches('export * from "@openrig/daemon/compat-string";')).toHaveLength(1);
      expect(reaches('import { a } from "@openrig/daemon/compat-array";')).toHaveLength(1);
      expect(reaches('import { a } from "@openrig/daemon/pattern/openrig-compat";')).toHaveLength(1);
      expect(reaches('const r = require("@openrig/daemon/compat");')).toHaveLength(1);
    });

    it("control: a different export, a module of another package, an unrelated bare package and a comment all stay quiet", () => {
      expect(reaches('import { a } from "@openrig/daemon/benign";')).toEqual([]);
      expect(reaches('import { a } from "@openrig/daemon/pattern/benign";')).toEqual([]);
      expect(reaches('import { a } from "@openrig/other";')).toEqual([]);
      expect(reaches('import { a } from "lodash";')).toEqual([]);
      expect(reaches('// import { a } from "@openrig/daemon/compat";')).toEqual([]);
    });

    it("an @openrig/* specifier that resolves to nothing is reported, and one of another package outside the workspace is not", () => {
      expect(unresolvedWorkspace(file, 'import { a } from "@openrig/daemon/nope";', fixture)).toEqual(["@openrig/daemon/nope"]);
      expect(unresolvedWorkspace(file, 'import { a } from "@openrig/missing-package";', fixture)).toEqual(["@openrig/missing-package"]);
      expect(unresolvedWorkspace(file, 'import { a } from "lodash"; import { b } from "@openrig/daemon/benign";', fixture)).toEqual([]);
    });
  });

  // Slice 2 (the path helpers) removes these; until then the list may only shrink. A file that is not here and imports the module fails the row below, and
  // a file listed here that no longer imports it fails the row after, so the list cannot go stale.
  const PENDING_SLICE_2 = [
    "domain/hosts/hosts-registry-reader.ts",
    "domain/recorded-spec-source-judge.ts",
    "domain/restore-check-service.ts",
    "domain/transcript-store.ts",
    "domain/user-settings/settings-store.ts",
  ];
  const importers = files.filter((f) => reachesCompat(f, readFileSync(f, "utf8"), REAL_WORKSPACE).length > 0).map((f) => relative(SRC, f)).sort();

  it("no src/domain file outside the pending slice imports openrig-compat", () => {
    const unexpected = importers.filter((f) => !PENDING_SLICE_2.includes(f));
    expect(unexpected, `${importers.length} of ${files.length} src/domain files import openrig-compat; ${PENDING_SLICE_2.length} are pending`).toEqual([]);
  });

  it("every pending file still imports it (the list shrinks as slices land)", () => {
    expect(PENDING_SLICE_2.filter((f) => !importers.includes(f))).toEqual([]);
  });
});

// The domain's registry loader is an OPTIONAL dependency (absent: nobody is registered, noHumanRegistry), so a production site that forgets to pass the
// real one reads as "no humans" and refuses every external address. These are the production sites that build the services; each passes the instance's own loader, checked by its value (a key bound to noHumanRegistry or another home fails). The
// census counts the sites it found so a wrong pattern cannot read as a clean zero.
describe("production sites hand the domain the instance's human registry (workspaces-egy6.1.1)", () => {
  // `value` is the expression the key must be bound to at that site: the loader of the instance's own home, never noHumanRegistry or another home.
  const OWN_HOME_LOADER = /loadHumanRegistry:\s*\(\)\s*=>\s*loadHumanRegistry\(getOpenRigHome\(\)\)/;
  const SITES: Array<{ file: string; call: RegExp; key: string; value: RegExp }> = [
    { file: "startup.ts", call: /new QueueRepository\(/g, key: "loadHumanRegistry", value: OWN_HOME_LOADER },
    { file: "startup.ts", call: /new MissionControlReadLayer\(/g, key: "loadHumanRegistry", value: OWN_HOME_LOADER },
    { file: "startup.ts", call: /new WorkflowRuntime\(/g, key: "humanFallbackSeat",
      value: /humanFallbackSeat:\s*\(\)\s*=>\s*resolveWorkflowHumanDestination\(openSettingsStore\(\),\s*\(\)\s*=>\s*loadHumanRegistry\(getOpenRigHome\(\)\)\)/ },
    // The stuck-exception ensurer is the second consumer of the same fallback seat (not a WorkflowRuntime construction, so the row above never saw it).
    { file: "startup.ts", call: /makeEnsureStuckExceptionItem\(\{/g, key: "humanFallbackSeat",
      value: /humanFallbackSeat:\s*\(\)\s*=>\s*resolveWorkflowHumanDestination\(openSettingsStore\(\),\s*\(\)\s*=>\s*loadHumanRegistry\(getOpenRigHome\(\)\)\)/ },
    { file: "index.ts", call: /runWakeLadderTick\(\{/g, key: "loadHumanRegistry", value: OWN_HOME_LOADER },
    { file: "routes/gateway.ts", call: /makeQueuePorts\(/g, key: "loadHumanRegistry", value: /loadHumanRegistry:\s*\(\)\s*=>\s*registry\b/ },
    { file: "domain/policies/delivery-digest-flush.ts", call: /makeQueuePorts\(/g, key: "loadHumanRegistry", value: /loadHumanRegistry:\s*\(\)\s*=>\s*reg\b/ },
    { file: "domain/gateway/slack/slack-subsystem.ts", call: /makeQueuePorts\(/g, key: "loadHumanRegistry",
      value: /loadHumanRegistry:\s*\(\)\s*=>\s*registrySurface\.loadHumanRegistry\(opts\.home\)/ },
  ];

  /** The text of the call that starts at `start` (the char after its open paren), to the matching close paren; comments and strings are not blanked, a key in one would not be a wiring. */
  function callText(text: string, start: number): string {
    let depth = 1; let i = start;
    for (; i < text.length && depth > 0; i++) { if (text[i] === "(") depth++; else if (text[i] === ")") depth--; }
    return text.slice(start, i);
  }

  it("each site passes the loader (and the census found every site)", () => {
    let found = 0;
    const missing: string[] = [];
    for (const site of SITES) {
      const text = withoutComments(readFileSync(join(SRC, site.file), "utf8"));
      const matches = [...text.matchAll(site.call)];
      expect(matches.length, `${site.file}: ${site.call} found no site`).toBeGreaterThan(0);
      for (const m of matches) {
        found++;
        const body = callText(text, (m.index ?? 0) + m[0].length);
        if (!body.includes(site.key)) missing.push(`${site.file}: ${m[0]} lacks ${site.key}`);
        else if (/\bnoHumanRegistry\b/.test(body)) missing.push(`${site.file}: ${m[0]} hands noHumanRegistry`);
        else if (!site.value.test(body)) missing.push(`${site.file}: ${m[0]} binds ${site.key} to something other than ${site.value}`);
      }
    }
    expect(found, "sites inspected").toBeGreaterThanOrEqual(SITES.length);
    expect(missing).toEqual([]);
  });

  it("every human-registry read in the composition root is of the instance's own home", () => {
    const text = withoutComments(readFileSync(join(SRC, "startup.ts"), "utf8"));
    const reads = [...text.matchAll(/\bloadHumanRegistry\(/g)];
    const wrong = reads
      .map((m) => callText(text, (m.index ?? 0) + m[0].length).slice(0, -1).trim())
      .filter((argument) => argument !== "getOpenRigHome()");
    console.log(`startup.ts: ${reads.length} loadHumanRegistry reads, ${wrong.length} of another home`);
    expect(reads.length, "population: the positive control that the filter sees the reads").toBeGreaterThanOrEqual(4);
    expect(wrong).toEqual([]);
  });
});
