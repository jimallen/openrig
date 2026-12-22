#!/usr/bin/env node
// Thin FS/git/CLI adapter around scripts/gate-selector-core.mjs (workspaces-qlw7 Parts 2-3 + workspaces-w0jx7).
// Invoked by default from run-merge-gate.sh (unless --full / MERGE_GATE_REACH_ONLY=0).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  GATE_PACKAGES,
  NIGHTLY_FILENAME_RE,
  extractPackageBinSources,
  formatSelectionReport,
  normalizeRelPath,
  selectGatePlan,
} from "./gate-selector-core.mjs";

/** @import { GateFileSources, GatePackageTests, NightlyEntry } from "./gate-selector-core.mjs" */

const RESOLVE_EXTS = [".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs"];

/**
 * @param {string} cwd
 * @param {readonly string[]} args
 */
function gitOut(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * @param {string} cwd
 * @param {readonly string[]} args
 * @returns {string | null}
 */
function tryGitOut(cwd, args) {
  try {
    return gitOut(cwd, args).trim();
  } catch {
    return null;
  }
}

/** @type {typeof import("./gate-selector.mjs").defaultNightlyDirForWorktree} */
export function defaultNightlyDirForWorktree(worktree) {
  const commonDir = tryGitOut(worktree, ["rev-parse", "--git-common-dir"]);
  if (commonDir) {
    const absCommon = realpathSync(resolve(worktree, commonDir));
    return join(dirname(absCommon), ".workspaces", "handoffs", "nightly");
  }
  return join(worktree, ".workspaces", "handoffs", "nightly");
}

/** @type {typeof import("./gate-selector.mjs").resolveDefaultBaseRef} */
export function resolveDefaultBaseRef(worktree) {
  for (const candidate of ["origin/release-7", "release-7", "HEAD~1"]) {
    const sha = tryGitOut(worktree, ["rev-parse", "--verify", `${candidate}^{commit}`]);
    if (sha) return sha;
  }
  return null;
}

/** @type {typeof import("./gate-selector.mjs").loadNightlyEntries} */
export function loadNightlyEntries(nightlyDir) {
  if (!nightlyDir || !existsSync(nightlyDir)) return [];
  let names;
  try {
    names = readdirSync(nightlyDir);
  } catch {
    return [];
  }
  /** @type {NightlyEntry[]} */
  const entries = [];
  for (const filename of names.sort()) {
    if (!NIGHTLY_FILENAME_RE.test(filename)) continue;
    try {
      const content = readFileSync(join(nightlyDir, filename), "utf8");
      entries.push({ filename, content });
    } catch {
      entries.push({ filename, content: "" });
    }
  }
  return entries;
}

/**
 * @param {string} dir
 * @param {string} root
 * @param {string[]} out
 */
function walkTestFiles(dir, root, out) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTestFiles(full, root, out);
    } else if (entry.isFile() && entry.name.endsWith(".test.ts")) {
      out.push(normalizeRelPath(relative(root, full)));
    }
  }
}

/** @type {typeof import("./gate-selector.mjs").collectPackageTests} */
export function collectPackageTests(worktree) {
  /** @type {GatePackageTests} */
  const result = { daemon: [], cli: [], tui: [] };
  for (const pkg of GATE_PACKAGES) {
    walkTestFiles(join(worktree, "packages", pkg, "test"), worktree, result[pkg]);
    result[pkg].sort();
  }
  return result;
}

/**
 * @param {string} worktree
 * @returns {{ exportsMap: Map<string, string>, binEntryFiles: string[] }}
 */
function loadWorkspaceMetadata(worktree) {
  /** @type {Map<string, string>} */
  const exportsMap = new Map();
  /** @type {Set<string>} */
  const binEntryFiles = new Set();
  const packagesDir = join(worktree, "packages");
  const pkgDirs = existsSync(packagesDir)
    ? readdirSync(packagesDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
    : [];
  for (const pkg of pkgDirs) {
    const pkgJsonPath = join(packagesDir, pkg, "package.json");
    if (!existsSync(pkgJsonPath)) continue;
    try {
      const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      const pkgName = pkgJson.name;
      if (pkgName) {
        exportsMap.set(pkgName, `packages/${pkg}/src/index.ts`);
        if (pkgJson.exports && typeof pkgJson.exports === "object") {
          for (const [sub, target] of Object.entries(pkgJson.exports)) {
            const raw = typeof target === "string" ? target : target?.import ?? target?.default;
            if (typeof raw !== "string") continue;
            const mapped = raw.replace(/^\.\/dist\//, `./packages/${pkg}/src/`).replace(/\.js$/, ".ts");
            const spec = sub === "." ? pkgName : `${pkgName}/${sub.replace(/^\.\//, "")}`;
            exportsMap.set(spec, normalizeRelPath(mapped));
          }
        }
      }
      for (const candidate of extractPackageBinSources(pkg, pkgJson)) {
        const resolved = tryResolveFile(resolve(worktree, candidate), worktree);
        binEntryFiles.add(resolved ?? candidate);
      }
    } catch {
      // Ignore malformed fixture package.json
    }
  }
  return { exportsMap, binEntryFiles: [...binEntryFiles].sort() };
}

/**
 * @param {string} absBase
 * @param {string} worktree
 * @returns {string | null}
 */
function tryResolveFile(absBase, worktree) {
  /** @type {string[]} */
  const candidates = [];
  if (/\.[cm]?js$/.test(absBase)) {
    const stem = absBase.replace(/\.[cm]?js$/, "");
    for (const ext of RESOLVE_EXTS) candidates.push(stem + ext);
  }
  candidates.push(absBase);
  for (const ext of RESOLVE_EXTS) candidates.push(absBase + ext);
  for (const ext of RESOLVE_EXTS) candidates.push(join(absBase, `index${ext}`));

  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) {
        const rel = normalizeRelPath(relative(worktree, candidate));
        if (!rel.startsWith("..")) return rel;
      }
    } catch {
      // continue
    }
  }
  return null;
}

/** @type {typeof import("./gate-selector.mjs").makeRepoImportResolver} */
export function makeRepoImportResolver(worktree, workspaceExports) {
  return (fromFile, spec) => {
    if (spec.startsWith(".")) {
      const absTarget = resolve(worktree, dirname(fromFile), spec);
      return tryResolveFile(absTarget, worktree);
    }
    const target = workspaceExports.get(spec);
    if (target !== undefined) {
      return tryResolveFile(resolve(worktree, target), worktree);
    }
    // Exact repo-relative file path (used by `@gate-subprocess-targets` declarations and static spawn derivation).
    if (!spec.startsWith("@") && /\.(?:[cm]?[jt]sx?|py|sh)$/.test(spec) && !spec.includes("..")) {
      const abs = resolve(worktree, spec);
      try {
        if (statSync(abs).isFile()) {
          const rel = normalizeRelPath(relative(worktree, abs));
          if (!rel.startsWith("..")) return rel;
        }
      } catch {
        // not a repo file
      }
    }
    return null;
  };
}

/** @implements {GateFileSources} */
class LazySourceMap {
  /** @param {string} worktree */
  constructor(worktree) {
    this.worktree = worktree;
    /** @type {Map<string, string>} */
    this.cache = new Map();
  }
  /**
   * @param {string} relPath
   * @returns {string}
   */
  get(relPath) {
    const norm = normalizeRelPath(relPath);
    const cached = this.cache.get(norm);
    if (cached !== undefined) return cached;
    const full = resolve(this.worktree, norm);
    let content = "";
    try {
      if (statSync(full).isFile()) content = readFileSync(full, "utf8");
    } catch {
      content = "";
    }
    this.cache.set(norm, content);
    return content;
  }
}

/** @type {typeof import("./gate-selector.mjs").parseCliArgs} */
export function parseCliArgs(argv) {
  const opts = {
    worktree: "",
    base: "",
    nightlyDir: "",
    jsonOut: "",
    nowIso: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--worktree") opts.worktree = argv[++i] ?? "";
    else if (arg === "--base") opts.base = argv[++i] ?? "";
    else if (arg === "--nightly-dir") opts.nightlyDir = argv[++i] ?? "";
    else if (arg === "--json-out") opts.jsonOut = argv[++i] ?? "";
    else if (arg === "--now") opts.nowIso = argv[++i] ?? "";
    else throw new Error(`gate-selector: unknown argument: ${arg}`);
  }
  return opts;
}

/** @type {typeof import("./gate-selector.mjs").runGateSelector} */
export function runGateSelector(opts) {
  const worktree = resolve(opts.worktree || process.cwd());
  const headRef = tryGitOut(worktree, ["rev-parse", "HEAD"]);
  if (!headRef) throw new Error(`gate-selector: not a git worktree: ${worktree}`);

  let baseRef = opts.base ? tryGitOut(worktree, ["rev-parse", "--verify", `${opts.base}^{commit}`]) : resolveDefaultBaseRef(worktree);
  /** @type {string[]} */
  let changedFiles = [];
  let diffText = "";

  if (baseRef) {
    const mergeBase = tryGitOut(worktree, ["merge-base", baseRef, headRef]) ?? baseRef;
    baseRef = mergeBase;
    const namesRaw = gitOut(worktree, ["diff", "--name-only", `${baseRef}..${headRef}`]);
    changedFiles = namesRaw.split("\n").map((s) => s.trim()).filter(Boolean);
    if (changedFiles.length > 0) {
      diffText = gitOut(worktree, ["diff", "-U0", `${baseRef}..${headRef}`]);
    }
  } else {
    baseRef = opts.base || "(unresolved)";
  }

  const nightlyDir = opts.nightlyDir || defaultNightlyDirForWorktree(worktree);
  const nightlyEntries = loadNightlyEntries(nightlyDir);
  const nowMs = opts.nowIso ? Date.parse(opts.nowIso) : Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new Error(`gate-selector: invalid --now timestamp: ${opts.nowIso}`);
  }

  const packageTests = collectPackageTests(worktree);
  const { exportsMap, binEntryFiles } = loadWorkspaceMetadata(worktree);
  const resolveImport = makeRepoImportResolver(worktree, exportsMap);
  const fileSources = new LazySourceMap(worktree);

  const plan = selectGatePlan({
    baseRef,
    headRef,
    changedFiles,
    diffText,
    packageTests,
    fileSources,
    resolveImport,
    nightlyEntries,
    nowMs,
    binEntryFiles,
  });

  if (opts.jsonOut) {
    mkdirSync(dirname(resolve(opts.jsonOut)), { recursive: true });
    writeFileSync(resolve(opts.jsonOut), `${JSON.stringify(plan, null, 2)}\n`, "utf8");
  }
  return plan;
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const plan = runGateSelector(opts);
    process.stdout.write(formatSelectionReport(plan));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 2;
  }
}
