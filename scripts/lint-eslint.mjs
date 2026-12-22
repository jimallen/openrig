#!/usr/bin/env node
// workspaces-wwb: runs ESLint (eslint.config.mjs) over the repo, one package group per process.
//
// Why groups: typed linting builds a TypeScript program per tsconfig and keeps every one it built. One process
// for the whole repo peaked at 10.3 GB and ran out of the default heap; one process per group peaks at the
// daemon tests (about 7.3 GB) and frees each program when its group ends.
//
// What is linted: every file git sees (tracked, or untracked and not ignored: `git ls-files --cached --others
// --exclude-standard`) with a JavaScript or TypeScript extension, so build output that git ignores (packages/*/dist,
// the daemon copies the cli build assembles under packages/cli/) is never linted, whatever has been built. Each file
// goes to the first group whose folder holds it, and to `rest` when none does: one group per file by construction.
//
// The bar: eslint-suppressions.json holds the findings that existed when the linter was added, per file and per
// rule. ESLint applies it on its own: a count above it fails, a count below it fails until it is pruned. ESLint does
// not notice an entry for a file that no longer exists (no group lints that file), so this script fails on one.
// Warnings fail too (--max-warnings 0).
//
// The record only falls. ESLint compares findings with the record, so a change that adds a finding AND raises its
// entry would pass ESLint; before ESLint runs, this script compares the record on disk with the record committed at a
// base, and fails on any per-file, per-rule count above the base's and on any file or rule the base's record does
// not hold. The base is the merge base of HEAD and, in order: `--base <ref>`, $LINT_ESLINT_BASE, or the integration
// branch (the highest-numbered local release-<N> branch, else origin/main). A base that cannot be resolved refuses
// the run (exit 2): the check is never skipped. One case has no record to compare: a base that predates the linter
// (no record and no scripts/lint-eslint.mjs), which is the range that introduces it; the run says so. Lint the
// integration branch after a merge with `--base <its sha before the merge>`: at its own tip the merge base is HEAD.
//
// Speed (workspaces-k41). The groups run in parallel, largest first, as long as the sum of their measured peaks stays
// within a memory cap ($LINT_ESLINT_MEMORY_GB, default 12); a group larger than the cap runs alone. Each group's output
// is printed whole when it ends. A --prune run is sequential: every group rewrites the one record file.
// ESLint's --cache is used only for a byte-identical input. typescript-eslint's FAQ: the cache "caches on a per-file
// basis ... will only work reliably for untyped rules", and typed rules depend on types across files, so a per-file
// cache can replay a stale result. The cache here is keyed by a hash of the whole input (every linted file, the
// record, every tsconfig, the lockfile, the type declarations under packages/*/dist, the Node version and the ESLint
// and typescript-eslint environment variables) and lives in this worktree's own git directory, never shared. Any change
// anywhere is a new key and a cold run; older keys are deleted; a cache file that does not parse is deleted, not used.
// A --prune run uses no cache.
//
//   node scripts/lint-eslint.mjs                 check, every group, then print the record's per-rule totals
//   node scripts/lint-eslint.mjs --prune         also lower the record where findings were fixed (and drop deleted files)
//   node scripts/lint-eslint.mjs --base <ref>    compare the record with the one at the merge base of HEAD and <ref>
//   node scripts/lint-eslint.mjs --no-cache      lint every file afresh
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * @typedef {Record<string, Record<string, { count: number }>>} SuppressionRecord
 * @typedef {{ name: string, peakGb: number, args: string[] }} LintRun
 * @typedef {(args: string[]) => string} GitRunner
 * @typedef {{ file: string, rule: string, base: number | null, now: number }} RecordRaise
 * @typedef {{ error?: Error | null, signal?: NodeJS.Signals | null, status?: number | null }} ChildResult
 */

export const SUPPRESSIONS_FILE = "eslint-suppressions.json";

/** Each group is linted in its own process; `rest` is everything else under the repo root. `peakGb` is the group's
 *  measured peak resident memory rounded up (workspaces-k41, at 49ba50474: 2.69, 5.61, 2.93, 2.22, 1.44 and 0.57 GB). */
export const GROUPS = [
  { name: "daemon-src", paths: ["packages/daemon/src"], peakGb: 3 },
  { name: "daemon-test", paths: ["packages/daemon/test"], peakGb: 6 },
  { name: "cli", paths: ["packages/cli"], peakGb: 3 },
  { name: "ui", paths: ["packages/ui"], peakGb: 2.5 },
  { name: "tui", paths: ["packages/tui"], peakGb: 1.5 },
];
export const REST_PEAK_GB = 1;

/** The file extensions ESLint lints here (eslint.config.mjs covers each). */
export const LINTED = /\.(?:[cm]?[jt]s|[jt]sx)$/;

/** Every file git sees under root with a linted extension, that exists (a staged delete is gone).
 *  @param {string} root
 *  @param {(path: string) => boolean} [exists]
 *  @returns {string[]} */
export function lintableFiles(root, exists = existsSync) {
  const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  return [...new Set(out.toString("utf8").split("\0"))].filter((f) => LINTED.test(f) && exists(join(root, f))).sort();
}

/** The ESLint runs: each group's files, then `rest`. A group with no files is not run (ESLint given no file lints ".").
 *  When `daemonTestShards > 1` and `daemon-test` has at least `DAEMON_TEST_SHARD_MIN_FILES` files, `daemon-test` is
 *  deterministically partitioned round-robin across `daemon-test-1..N` (exact disjoint cover). */
export const DAEMON_TEST_SHARDS_ENV = "LINT_ESLINT_DAEMON_TEST_SHARDS";
export const DEFAULT_DAEMON_TEST_SHARDS = 1;
export const WIDE_CAP_DAEMON_TEST_SHARDS = 3;
export const WIDE_CAP_THRESHOLD_GB = 18;
export const MAX_DAEMON_TEST_SHARDS = 8;
export const DAEMON_TEST_SHARD_MIN_FILES = 200;
export const DAEMON_TEST_SHARD_PEAK_GB = 5;

/**
 * @param {NodeJS.ProcessEnv} env
 * @param {number} [capGb]
 * @returns {number}
 */
export function daemonTestShardsCount(env, capGb = DEFAULT_MEMORY_GB) {
  const raw = env[DAEMON_TEST_SHARDS_ENV];
  if (raw !== undefined && raw !== "") {
    const value = Number(raw);
    if (Number.isInteger(value) && value >= 1 && value <= MAX_DAEMON_TEST_SHARDS) return value;
  }
  return capGb >= WIDE_CAP_THRESHOLD_GB ? WIDE_CAP_DAEMON_TEST_SHARDS : DEFAULT_DAEMON_TEST_SHARDS;
}

/**
 * @param {string[]} files
 * @param {number} shards
 * @returns {string[][]}
 */
export function shardFiles(files, shards) {
  /** @type {string[][]} */
  const buckets = Array.from({ length: shards }, () => []);
  for (const [i, file] of files.entries()) {
    const bucket = buckets[i % shards];
    if (bucket === undefined) throw new TypeError("cannot shard files into " + String(shards) + " shards");
    bucket.push(file);
  }
  return buckets.filter((b) => b.length > 0);
}

/**
 * @param {string[]} files
 * @param {string[]} [extra]
 * @param {{ daemonTestShards?: number }} [options]
 * @returns {LintRun[]}
 */
export function groupRuns(files, extra = [], { daemonTestShards = 1 } = {}) {
  /** @param {string} f */
  const groupOf = (f) => GROUPS.find((g) => g.paths.some((p) => f.startsWith(`${p}/`)))?.name ?? "rest";
  /** @type {LintRun[]} */
  const runs = [];
  for (const name of [...GROUPS.map((g) => g.name), "rest"]) {
    const own = files.filter((f) => groupOf(f) === name);
    if (own.length === 0) continue;
    if (name === "daemon-test" && daemonTestShards > 1 && own.length >= DAEMON_TEST_SHARD_MIN_FILES) {
      const buckets = shardFiles(own, daemonTestShards);
      for (const [i, bucket] of buckets.entries()) {
        runs.push({ name: `daemon-test-${i + 1}`, peakGb: DAEMON_TEST_SHARD_PEAK_GB, args: [...extra, "--", ...bucket] });
      }
      continue;
    }
    runs.push({ name, peakGb: GROUPS.find((g) => g.name === name)?.peakGb ?? REST_PEAK_GB, args: [...extra, "--", ...own] });
  }
  return runs;
}

/** The arguments every group run gets: warnings fail, a file the config ignores (vendored code) is skipped without a
 *  warning, and only --prune may change the record.
 *  @param {boolean} prune
 *  @returns {string[]} */
export function eslintExtraArgs(prune) {
  return ["--max-warnings", "0", "--no-warn-ignored", ...(prune ? ["--prune-suppressions"] : [])];
}

/** Entries of the suppressions record whose file does not exist (relative to root).
 *  @param {SuppressionRecord} record
 *  @param {string} root
 *  @param {(path: string) => boolean} [exists]
 *  @returns {string[]} */
export function staleEntries(record, root, exists = existsSync) {
  return Object.keys(record).filter((file) => !exists(join(root, file)));
}

/** Per-rule totals of a suppressions record, largest first.
 *  @param {SuppressionRecord} record
 *  @returns {Record<string, number>} */
export function ruleTotals(record) {
  /** @type {Record<string, number>} */
  const totals = {};
  for (const rules of Object.values(record)) {
    for (const [rule, { count }] of Object.entries(rules)) totals[rule] = (totals[rule] ?? 0) + count;
  }
  return Object.fromEntries(Object.entries(totals).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

/** The environment variable naming the base ref when no --base is given. */
export const BASE_ENV = "LINT_ESLINT_BASE";

/** The branch units merge into: the highest-numbered `release-<N>` among `branches`, else origin/main.
 *  @param {string[]} branches
 *  @returns {string} */
export function integrationBranch(branches) {
  const releases = branches
    .map((name) => /^release-(\d+)$/.exec(name))
    .filter((match) => match !== null)
    .sort((a, b) => Number(b[1]) - Number(a[1]));
  const newest = releases[0];
  return newest !== undefined ? newest[0] : "origin/main";
}

/** The ref the record is compared with: `--base <ref>`, else $LINT_ESLINT_BASE, else the integration branch.
 *  @param {string[]} argv
 *  @param {NodeJS.ProcessEnv} env
 *  @param {string[]} branches
 *  @returns {string} */
export function baseRef(argv, env, branches) {
  const at = argv.indexOf("--base");
  if (at >= 0) {
    const ref = argv[at + 1];
    if (!ref || ref.startsWith("--")) throw new Error("--base needs a ref");
    return ref;
  }
  const fromEnv = env[BASE_ENV];
  if (fromEnv) return fromEnv;
  return integrationBranch(branches);
}

/** Every per-file, per-rule entry of `current` above `base`'s; a file or rule `base` does not hold is always one.
 *  `renames` maps a file's new path to the path it had at the base (a git rename, `renamedSince`): a renamed file is
 *  compared with its old path's entries, so a move is not new debt, and a count above its old entry is still a raise.
 *  A rename is honoured only while the old path is gone from `current`: a copy gets no second credit for one entry.
 *  @param {SuppressionRecord} base
 *  @param {SuppressionRecord} current
 *  @param {Record<string, string>} [renames]
 *  @returns {RecordRaise[]} */
export function recordRaises(base, current, renames = {}) {
  /** @type {RecordRaise[]} */
  const raises = [];
  for (const [file, rules] of Object.entries(current)) {
    /** @type {string | undefined} */
    const renamed = renames[file];
    const was_ = renamed !== undefined && !(renamed in current) ? renamed : file;
    for (const [rule, { count }] of Object.entries(rules)) {
      const was = base[was_]?.[rule];
      if (was === undefined || count > was.count) raises.push({ file, rule, base: was?.count ?? null, now: count });
    }
  }
  return raises;
}

/** @param {string} root @returns {GitRunner} */
const gitIn = (root) => (args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });

/** Whether `path` exists in commit `sha`.
 *  @param {GitRunner} git
 *  @param {string} sha
 *  @param {string} path
 *  @returns {boolean} */
function inCommit(git, sha, path) {
  try {
    git(["cat-file", "-e", `${sha}:${path}`]);
    return true;
  } catch {
    return false;
  }
}

/** The record committed at the merge base of HEAD and `ref`: { mergeBase, record }, or record null when the merge base
 *  predates the linter. Throws when the ref or the merge base cannot be resolved, or the base has the linter and no record.
 *  @param {string} root
 *  @param {string} ref
 *  @param {GitRunner} [git]
 *  @returns {{ mergeBase: string, record: SuppressionRecord | null }} */
export function baseRecord(root, ref, git = gitIn(root)) {
  let refSha;
  let mergeBase;
  try {
    refSha = git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).trim();
  } catch {
    throw new Error(`base ${ref} is not a commit here`);
  }
  try {
    mergeBase = git(["merge-base", refSha, "HEAD"]).trim();
  } catch {
    throw new Error(`HEAD has no merge base with ${ref} (${refSha})`);
  }
  if (inCommit(git, mergeBase, SUPPRESSIONS_FILE)) {
    /** @type {SuppressionRecord} */
    const record = JSON.parse(git(["show", `${mergeBase}:${SUPPRESSIONS_FILE}`]));
    return { mergeBase, record };
  }
  if (inCommit(git, mergeBase, "scripts/lint-eslint.mjs")) {
    throw new Error(`the merge base ${mergeBase} has scripts/lint-eslint.mjs but no ${SUPPRESSIONS_FILE}`);
  }
  return { mergeBase, record: null };
}

/** { newPath: oldPath } for every file git sees as renamed between `mergeBase` and the working tree (`git diff -M`).
 *  A git failure gives no renames: the check then compares by path alone, which is the stricter reading.
 *  @param {GitRunner} git
 *  @param {string} mergeBase
 *  @returns {Record<string, string>} */
export function renamedSince(git, mergeBase) {
  let out;
  try {
    out = git(["diff", "-M", "--name-status", "-z", mergeBase]);
  } catch {
    return {};
  }
  /** @type {Record<string, string>} */
  const renames = {};
  const fields = out.split("\0");
  for (let i = 0; i < fields.length; i += 1) {
    const status = fields[i] ?? "";
    if (/^R\d*$/.test(status)) {
      const newPath = fields[i + 2];
      const oldPath = fields[i + 1];
      if (newPath !== undefined && oldPath !== undefined) renames[newPath] = oldPath;
      i += 2;
    } else if (/^C\d*$/.test(status)) {
      i += 2;
    } else if (status) {
      i += 1;
    }
  }
  return renames;
}

/** The record check, before ESLint runs: { code, lines }. Code 0 passes, 1 a count rose, 2 refused (no base).
 *  @param {string} root
 *  @param {SuppressionRecord} record
 *  @param {string[]} argv
 *  @param {NodeJS.ProcessEnv} env
 *  @param {GitRunner} [git]
 *  @returns {{ code: number, lines: string[] }} */
export function checkRecord(root, record, argv, env, git = gitIn(root)) {
  /** @type {string} */
  let ref;
  /** @type {{ mergeBase: string, record: SuppressionRecord | null }} */
  let base;
  try {
    const branches = git(["for-each-ref", "--format=%(refname:short)", "refs/heads/"]).split("\n").filter(Boolean);
    ref = baseRef(argv, env, branches);
    base = baseRecord(root, ref, git);
  } catch (error) {
    return { code: 2, lines: [`lint:eslint: REFUSED: no base to compare ${SUPPRESSIONS_FILE} with: ${error instanceof Error ? error.message : String(error)}`,
      `  name one with --base <ref> or ${BASE_ENV}=<ref>`] };
  }
  if (base.record === null) {
    return { code: 0, lines: [`lint:eslint: base ${ref} (merge base ${base.mergeBase}) predates the linter: this range adds it, so its ${SUPPRESSIONS_FILE} is the starting record`] };
  }
  const renames = renamedSince(git, base.mergeBase);
  const baseEntries = base.record;
  const raises = recordRaises(baseEntries, record, renames);
  if (raises.length === 0) {
    const moved = Object.keys(renames).filter((file) => {
      const oldPath = renames[file];
      return record[file] !== undefined && oldPath !== undefined && baseEntries[oldPath] !== undefined;
    }).length;
    return { code: 0, lines: [`lint:eslint: ${SUPPRESSIONS_FILE} holds no count above the base ${ref} (merge base ${base.mergeBase})${moved > 0 ? `; ${moved} renamed file${moved === 1 ? "" : "s"} compared with ${moved === 1 ? "its" : "their"} old path${moved === 1 ? "" : "s"}` : ""}`] };
  }
  return { code: 1, lines: [
    `lint:eslint: ${SUPPRESSIONS_FILE} rises above the base ${ref} (merge base ${base.mergeBase}); the record may only fall:`,
    ...raises.map((r) => `  ${r.file}  ${r.rule}  ${r.base === null ? "not in the base" : r.base} -> ${r.now}`),
  ] };
}

/** The environment variable naming the memory cap, in GB, that the groups running at once must fit in. */
export const MEMORY_ENV = "LINT_ESLINT_MEMORY_GB";
export const DEFAULT_MEMORY_GB = 12;

/** The cap from the environment: a positive number of GB, else the default.
 *  @param {NodeJS.ProcessEnv} env
 *  @returns {number} */
export function memoryCapGb(env) {
  const value = Number(env[MEMORY_ENV]);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_MEMORY_GB;
}

/** The next run to start, or undefined to wait: the largest pending run whose peak fits beside the running ones within
 *  the cap; when nothing runs, the largest pending run whatever its size (a group larger than the cap runs alone).
 *  @template {{ name: string, peakGb: number }} R
 *  @param {R[]} pending
 *  @param {R[]} running
 *  @param {number} capGb
 *  @returns {R | undefined} */
export function nextToStart(pending, running, capGb) {
  const inUse = running.reduce((sum, run) => sum + run.peakGb, 0);
  const bySize = [...pending].sort((a, b) => b.peakGb - a.peakGb);
  if (running.length === 0) return bySize[0];
  return bySize.find((run) => inUse + run.peakGb <= capGb);
}

/** Runs every run through `start` (run => Promise<exit code>), as many at once as the cap allows; resolves to the
 *  runs' codes by name. `start` is injected so the schedule can be tested without ESLint.
 *  @template {{ name: string, peakGb: number }} R
 *  @param {R[]} runs
 *  @param {number} capGb
 *  @param {(run: R) => Promise<number>} start
 *  @returns {Promise<Record<string, number>>} */
export async function runWithinCap(runs, capGb, start) {
  const pending = [...runs];
  /** @type {R[]} */
  const running = [];
  /** @type {Record<string, number>} */
  const codes = {};
  /** @type {Promise<void>} */
  const drained = new Promise((resolve, reject) => {
    const pump = () => {
      if (pending.length === 0 && running.length === 0) { resolve(); return; }
      for (let run = nextToStart(pending, running, capGb); run; run = nextToStart(pending, running, capGb)) {
        pending.splice(pending.indexOf(run), 1);
        running.push(run);
        start(run).then((code) => {
          codes[run.name] = code;
          running.splice(running.indexOf(run), 1);
          pump();
        }, reject);
      }
    };
    pump();
  });
  await drained;
  return codes;
}

/** Environment variables that can change what ESLint or typescript-eslint report, so they are part of the cache key. */
export const KEYED_ENV = /^(ESLINT|TSESTREE|TYPESCRIPT_ESLINT|TS_NODE|DEBUG$)/;

/** The input of a lint run beyond the linted files: every tsconfig git sees, the lockfile, the record, and the type
 *  declarations the typed programs read from build output (packages/<p>/dist/**\/*.d.ts, git-ignored).
 *  @param {string} root
 *  @returns {string[]} */
export function extraInputs(root) {
  const seen = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, maxBuffer: 64 * 1024 * 1024 })
    .toString("utf8").split("\0").filter((f) => /(^|\/)tsconfig[^/]*\.json$/.test(f));
  /** @type {string[]} */
  const dts = [];
  /** @param {string} dir */
  const walk = (dir) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".d.ts")) dts.push(path);
    }
  };
  for (const pkg of existsSync(join(root, "packages")) ? readdirSync(join(root, "packages")) : []) {
    if (existsSync(join(root, "packages", pkg, "dist"))) walk(`packages/${pkg}/dist`);
  }
  return [...seen, "package-lock.json", SUPPRESSIONS_FILE, ...dts].filter((f) => existsSync(join(root, f))).sort();
}

/** The cache key: a hash of the Node version, the keyed environment, and the path and bytes of every input file.
 *  @param {string} root
 *  @param {string[]} files
 *  @param {NodeJS.ProcessEnv} env
 *  @param {string} nodeVersion
 *  @param {(file: string) => Uint8Array} [read]
 *  @returns {string} */
export function cacheKey(root, files, env, nodeVersion, read = (f) => readFileSync(join(root, f))) {
  const hash = createHash("sha256");
  hash.update(`lint-eslint cache v1\0${nodeVersion}\0`);
  for (const name of Object.keys(env).filter((n) => KEYED_ENV.test(n)).sort()) hash.update(`env ${name}=${env[name]}\0`);
  for (const file of [...new Set(files)].sort()) {
    const bytes = read(file);
    hash.update(`file ${file}\0${bytes.length}\0`).update(bytes);   // length-prefixed: no content can pose as a boundary
  }
  return hash.digest("hex");
}

/** This worktree's cache directory for `key`, in its own git directory; other keys' directories are deleted, and a
 *  group cache file that does not parse is deleted rather than used. Returns the directory.
 *  @param {string} gitDir
 *  @param {string} key
 *  @returns {string} */
export function prepareCache(gitDir, key) {
  const parent = join(gitDir, "openrig-lint-eslint-cache");
  mkdirSync(parent, { recursive: true });
  for (const entry of readdirSync(parent)) if (entry !== key) rmSync(join(parent, entry), { recursive: true, force: true });
  const dir = join(parent, key);
  mkdirSync(dir, { recursive: true });
  for (const entry of readdirSync(dir)) {
    try { JSON.parse(readFileSync(join(dir, entry), "utf8")); } catch { rmSync(join(dir, entry), { force: true }); }
  }
  return dir;
}

/** The arguments that point one group at its file in the cache directory (content strategy: a checkout that rewrites a
 *  file with the same bytes keeps its entry).
 *  @param {string} dir
 *  @param {string} group
 *  @returns {string[]} */
export function cacheArgs(dir, group) {
  return ["--cache", "--cache-strategy", "content", "--cache-location", join(dir, `${group}.json`)];
}

/** How a run uses the cache and the cap: --prune rewrites the record from every group, so it runs one group at a time
 *  (cap 0, 1 shard) with no cache; --no-cache lints afresh; otherwise the cache, shard count and cap from the environment.
 *  @param {string[]} argv
 *  @param {NodeJS.ProcessEnv} env
 *  @returns {{ prune: boolean, useCache: boolean, capGb: number, daemonTestShards: number }} */
export function runPlan(argv, env) {
  const prune = argv.includes("--prune");
  const capGb = prune ? 0 : memoryCapGb(env);
  return {
    prune,
    useCache: !prune && !argv.includes("--no-cache"),
    capGb,
    daemonTestShards: prune ? 1 : daemonTestShardsCount(env, capGb),
  };
}

/** A child's exit: its status, or 1 when it was killed or could not start (never read as a pass).
 *  @param {ChildResult} result
 *  @returns {number} */
export function exitOf(result) {
  if (result.error || result.signal || typeof result.status !== "number") return 1;
  return result.status;
}

/**
 * @param {string[]} argv
 * @returns {Promise<number>}
 */
async function main(argv) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const { prune, useCache, capGb, daemonTestShards } = runPlan(argv, process.env);
  const recordPath = join(root, SUPPRESSIONS_FILE);
  /** @type {SuppressionRecord} */
  let record = JSON.parse(readFileSync(recordPath, "utf8"));
  const checked = checkRecord(root, record, argv, process.env);
  for (const line of checked.lines) (checked.code === 0 ? console.log : console.error)(line);
  if (checked.code !== 0) return checked.code;
  const stale = staleEntries(record, root);
  if (stale.length > 0 && !prune) {
    console.error(`lint:eslint: ${SUPPRESSIONS_FILE} has entries for files that no longer exist (run with --prune):`);
    for (const file of stale) console.error(`  ${file}`);
    return 1;
  }
  if (stale.length > 0) {
    for (const file of stale) delete record[file];
    writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`);
  }
  const eslintPackage = createRequire(import.meta.url).resolve("eslint/package.json");
  /** @type {{ bin: { eslint: string } }} */
  const eslintManifest = JSON.parse(readFileSync(eslintPackage, "utf8"));
  const eslintBin = join(dirname(eslintPackage), eslintManifest.bin.eslint);
  // The daemon test group's typed program needs more than node's default heap (measured: 4 GB ran out).
  const env = { ...process.env, NODE_OPTIONS: `${process.env["NODE_OPTIONS"] ?? ""} --max-old-space-size=10240`.trim() };
  const extra = eslintExtraArgs(prune);
  const started = Date.now();
  const files = lintableFiles(root);
  console.log(`lint:eslint: ${files.length} files git sees`);
  let worst = files.length === 0 ? 1 : 0;   // nothing to lint is a broken instrument, never a pass
  /** @type {string | undefined} */
  let cacheDir;
  if (useCache) {
    const key = cacheKey(root, [...files, ...extraInputs(root)], process.env, process.version);
    cacheDir = prepareCache(gitIn(root)(["rev-parse", "--absolute-git-dir"]).trim(), key);
    console.log(`lint:eslint: cache ${key.slice(0, 12)} (a hit only on a byte-identical input) in ${cacheDir}`);
  }
  console.log(`lint:eslint: groups run within ${prune ? "one at a time (--prune)" : `${capGb} GB (${MEMORY_ENV})`}`);
  const runs = groupRuns(files, extra, { daemonTestShards }).map((run) => {
    if (!cacheDir) return run;
    const at = run.args.indexOf("--");
    return { ...run, args: [...run.args.slice(0, at), ...cacheArgs(cacheDir, run.name), ...run.args.slice(at)] };
  });
  /** @type {(run: LintRun) => Promise<number>} */
  const start = (run) => new Promise((resolve) => {
    const t0 = Date.now();
    /** @type {Buffer[]} */
    const out = [];
    const child = spawn(process.execPath, [eslintBin, ...run.args], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => out.push(d));
    let ended = false;
    /** @param {ChildResult} result */
    const done = (result) => {
      if (ended) return;   // an 'error' can be followed by 'close': report the run once
      ended = true;
      const code = exitOf(result);
      process.stdout.write(Buffer.concat(out));
      console.log(`lint:eslint ${run.name}: ${run.args.length - run.args.indexOf("--") - 1} files, exit ${code} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
      resolve(code);
    };
    child.on("error", (error) => done({ error }));
    child.on("close", (status, signal) => done({ status, signal }));
  });
  const codes = await runWithinCap(runs, capGb, start);
  for (const code of Object.values(codes)) worst = Math.max(worst, code);
  record = JSON.parse(readFileSync(recordPath, "utf8"));
  const totals = ruleTotals(record);
  const sum = Object.values(totals).reduce((a, b) => a + b, 0);
  console.log(`lint:eslint: recorded debt ${sum} findings in ${Object.keys(record).length} files, per rule:`);
  for (const [rule, n] of Object.entries(totals)) console.log(`  ${String(n).padStart(6)}  ${rule}`);
  console.log(`lint:eslint: ${worst === 0 ? "PASS" : "FAIL"} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  return worst;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = await main(process.argv.slice(2));
