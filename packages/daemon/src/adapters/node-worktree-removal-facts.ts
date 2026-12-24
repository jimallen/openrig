// Node adapter for the worktree removal facts port. CLI sweep and gc share these probes.
import { execFile } from "node:child_process";
import { type Dirent, promises as fs } from "node:fs";
import * as path from "node:path";
import { OPERATION_MARKERS, PYTHON_DIST_INFO_DIR, dependencyTreeCandidate, dependencyTreeCandidates, isDependencyTreeRoot, isUnderDependencyTree, looksLikeBareRepository, looksSecret, type DependencyTreeCandidate, type PresentTreeFacts, type WorktreeRemovalFacts, type WorktreeRemovalFactsReader } from "../domain/worktree/worktree-removal.js";
import { isSwiftPackageMirror, leadsToSwiftPackageRepository, swiftPackageCheckout } from "../domain/worktree/swift-package-checkout.js";
import type { TrackedDerivation } from "../domain/worktree/tracked-derivation.js";
import { hostProcessCwds } from "./host-process-cwds.js";
import { linuxProcCwds, nodeProcCwdsIo, type ProcCwdsIo } from "./linux-proc-cwds.js";
import { derivedFromTracked, type DerivationOptions } from "./node-tracked-derivation.js";
import type { ProcessCwds, UnplacedProcess, WorktreeProcess } from "../domain/worktree-sweep.js";

export interface CwdProbeResult {
  cwds: string[];
  unreadable: number;
  processes?: readonly WorktreeProcess[] | undefined;
  /** Why the processes of this user could not all be inspected. */
  processDetailsError?: string;
  /** The ones that do not show their working directory, when they are all that `processDetailsError` is about. */
  unplaced?: readonly UnplacedProcess[];
}

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
  /** The call was ended because it ran past its time limit. */
  timedOut?: boolean;
}

/** Run the CLI. With timeoutMs, a call still running then is killed; give one only to a call that changes nothing. */
export function git(args: string[], cwd: string, timeoutMs?: number): Promise<GitResult> {
  const excluded = new Set(["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]);
  const env: NodeJS.ProcessEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !excluded.has(key))),
    GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
  return new Promise((resolve) => {
    execFile("git", args, { cwd, env, maxBuffer: 64 * 1024 * 1024, ...(timeoutMs === undefined ? {} : { timeout: timeoutMs, killSignal: "SIGKILL" }) }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : 127) : 0;
      // A listing over maxBuffer is also killed, but then the error has a code.
      const timedOut = timeoutMs !== undefined && err?.killed === true && typeof err.code !== "string";
      resolve({ code, stdout: stdout, stderr: stderr, ...(timedOut ? { timedOut } : {}) });
    });
  });
}

export interface ListedWorktree {
  path: string;
  head: string | null;
  branch: string | null;
  bare: boolean;
  locked: string | null;
  prunable: string | null;
}

/** What running `lsof -d cwd -Fn` produced: its stdout and, if the run errored, the error (exec's `code` is a number for an exit status). */
export interface LsofRun {
  stdout: string;
  error: { code?: unknown; message: string } | null;
}

/** Injectable for tests: the platform and the lsof command runner. The defaults are the real ones. */
export interface CwdProbeDeps {
  platform?: NodeJS.Platform;
  /** Injectable for tests: the Linux process table. */
  proc?: ProcCwdsIo;
  lsof?: () => Promise<LsofRun>;
  /** Injectable for tests: the real runner's stdout buffer limit, so a cut-off listing can be produced cheaply. */
  lsofMaxBuffer?: number;
}

const LSOF_MAX_BUFFER = 64 * 1024 * 1024;

function runLsof(maxBuffer: number): Promise<LsofRun> {
  return new Promise((resolve) => {
    execFile("lsof", ["-d", "cwd", "-Fn"], { maxBuffer }, (err, stdout) => {
      resolve({ stdout: stdout, error: err ? { code: err.code, message: err.message } : null });
    });
  });
}

/**
 * macOS and other non-Linux hosts. lsof exits 1 when it could not inspect some processes yet still
 * prints the rest, and that exit status alone is tolerated. Anything else (lsof missing, killed,
 * output cut off at the buffer limit, any other status) or an empty list is a probe failure
 * (thrown), never a partial or empty "nothing in use": a cut-off listing could omit the very
 * process standing in a worktree.
 */
export async function lsofCwdProbe(run: () => Promise<LsofRun>): Promise<CwdProbeResult> {
  const res = await run();
  if (res.error) {
    if (res.error.code === "ENOENT") throw new Error(`lsof unavailable: ${res.error.message}`);
    if (res.error.code !== 1) {
      const code = res.error.code;
      const label = typeof code === "number" || typeof code === "string" ? String(code) : "no exit status";
      throw new Error(`lsof failed (${label}): ${res.error.message}`);
    }
  }
  const cwds = res.stdout.split("\n").filter((l) => l.startsWith("n/")).map((l) => l.slice(1));
  if (cwds.length === 0) throw new Error("lsof returned no process working directories");
  // unreadable stays 0: lsof prints no record for a process it may not inspect (measured: exit 0, empty stderr, a third of
  // the process table absent), so there is no signal to count. Documented in docs/reference/worktree-sweep.md.
  return { cwds, unreadable: 0 };
}

/** Adds the processes of this user to a survey: who they are, and those that could not be placed. */
async function withOwnProcesses(survey: CwdProbeResult, read: () => Promise<ProcessCwds>): Promise<CwdProbeResult> {
  const own = await read().catch((err: unknown): ProcessCwds => ({ ok: false, reason: String(err) }));
  if (own.ok) return { ...survey, processes: own.processes };
  return { ...survey, processes: own.processes, processDetailsError: own.reason, ...(own.unplaced ? { unplaced: own.unplaced } : {}) };
}

export async function defaultCwdProbe(deps: CwdProbeDeps = {}): Promise<CwdProbeResult> {
  if ((deps.platform ?? process.platform) === "linux") {
    const cwds: string[] = [];
    let unreadable = 0;
    const io = deps.proc ?? nodeProcCwdsIo();
    for (const entry of await io.listPids()) {
      try {
        cwds.push(await io.cwdOf(entry));
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ESRCH") continue; // process exited between readdir and readlink
        unreadable += 1;
      }
    }
    return withOwnProcesses({ cwds, unreadable }, deps.proc ? linuxProcCwds(deps.proc) : hostProcessCwds());
  }
  const result = await lsofCwdProbe(deps.lsof ?? (() => runLsof(deps.lsofMaxBuffer ?? LSOF_MAX_BUFFER)));
  if (deps.platform || deps.lsof) return result;
  return withOwnProcesses(result, hostProcessCwds());
}

function errnoCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("code" in err)) return undefined;
  return typeof err.code === "string" ? err.code : undefined;
}

// The dependency-tree exemption is the domain's (dependencyTreeCandidate, dependencyTreeCandidates, isDependencyTreeRoot, isUnderDependencyTree):
// this adapter only probes the marker files it names (`package.json`, `pyvenv.cfg`, PEP 376 `.dist-info/METADATA`), and asks it.
// Any filesystem error other than ENOENT/ENOTDIR throws (caller keeps the worktree fail-closed as ignored-files-unreadable).
async function hasPackageJson(worktree: string, relDir: string): Promise<boolean> {
  try {
    return (await fs.stat(path.join(worktree, relDir, "package.json"))).isFile();
  } catch (err) {
    if (errnoCode(err) === "ENOENT") return false;
    throw err;
  }
}

async function hasPyvenvCfg(worktree: string, ownerDir: string): Promise<boolean> {
  try {
    // workspaces-a6xt: lstat refuses symlinked pyvenv.cfg (consistent with non-symlink *.dist-info); only a regular file qualifies.
    return (await fs.lstat(path.join(worktree, ownerDir, "pyvenv.cfg"))).isFile();
  } catch (err) {
    const code = errnoCode(err);
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw err;
  }
}

async function hasPythonDistInfoMetadata(worktree: string, rootDir: string): Promise<boolean> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(path.join(worktree, rootDir), { withFileTypes: true });
  } catch (err) {
    const code = errnoCode(err);
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw err;
  }
  for (const entry of entries) {
    // Only direct non-symlink `<pkg>.dist-info` directories qualify (Dirent.isDirectory() is false for symlinks).
    if (!entry.isDirectory() || !PYTHON_DIST_INFO_DIR.test(entry.name)) continue;
    try {
      if ((await fs.stat(path.join(worktree, rootDir, entry.name, "METADATA"))).isFile()) return true;
    } catch (err) {
      const code = errnoCode(err);
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw err;
    }
  }
  return false;
}

async function isVerifiedDependencyTree(
  worktree: string,
  candidate: DependencyTreeCandidate,
  verifiedCache: Map<string, boolean>,
): Promise<boolean> {
  const cacheKey = candidate.kind === "node_modules"
    ? `node_modules:${candidate.ownerDir}`
    : `python-site-packages:${candidate.rootDir}`;
  const cached = verifiedCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const verified = candidate.kind === "node_modules"
    ? await hasPackageJson(worktree, candidate.ownerDir)
    : (await hasPyvenvCfg(worktree, candidate.ownerDir)) || (await hasPythonDistInfoMetadata(worktree, candidate.rootDir));
  verifiedCache.set(cacheKey, verified);
  return verified;
}

/** The first of `rel`'s dependencyTreeCandidates that holds a verified marker, in the order the rule reads them, or null. */
async function firstDependencyTree(
  worktree: string,
  rel: string,
  verifiedCache: Map<string, boolean>,
): Promise<DependencyTreeCandidate | null> {
  for (const candidate of dependencyTreeCandidates(rel)) {
    if (await isVerifiedDependencyTree(worktree, candidate, verifiedCache)) return candidate;
  }
  return null;
}

/** The first verified `node_modules` dependency tree above `rel`, or null. Used by the nested-repo walk, which skips verified `node_modules` but still inspects Python `site-packages` (workspaces-a6xt). */
async function firstNodeModulesTree(
  worktree: string,
  rel: string,
  verifiedCache: Map<string, boolean>,
): Promise<DependencyTreeCandidate | null> {
  for (const candidate of dependencyTreeCandidates(rel)) {
    if (candidate.kind !== "node_modules") continue;
    if (await isVerifiedDependencyTree(worktree, candidate, verifiedCache)) return candidate;
  }
  return null;
}

export const WALK_ENTRY_CAP = 500_000;

/** Finds `.git` entries under an ignored directory, bare repositories, which have none, and links in the place of SwiftPM's; the outer listing does not descend into nested repos. */
async function findNestedRepos(
  worktree: string,
  relDir: string,
  found: string[],
  budget: { left: number; cap: number },
  verifiedCache: Map<string, boolean>,
): Promise<void> {
  const entries = await fs.readdir(path.join(worktree, relDir), { withFileTypes: true });
  if (isSwiftPackageMirror(relDir) || looksLikeBareRepository(entries.map((e) => e.name))) found.push(relDir);
  for (const e of entries) {
    if (--budget.left < 0) throw new Error(`more than ${String(budget.cap)} entries under ignored paths`);
    const rel = `${relDir}/${e.name}`;
    if (e.name === ".git") found.push(rel);
    else if (e.isSymbolicLink() && leadsToSwiftPackageRepository(rel)) found.push(rel);
    else if (e.isDirectory()) {
      const candidate = dependencyTreeCandidate(rel);
      if (
        candidate?.kind === "node_modules"
        && (await isVerifiedDependencyTree(worktree, candidate, verifiedCache))
        && isDependencyTreeRoot(rel, (dir) => dir === candidate.ownerDir)
      ) continue;
      await findNestedRepos(worktree, rel, found, budget, verifiedCache);
    }
  }
}

// The facts adapter probes markers only for secret-looking files (the rule's predicate): a non-secret ignored file can never keep a
// tree, and reading for every one would turn a stat error on any of them into a refusal z3 never made.
interface IgnoredScan {
  secrets: string[];
  packageJsonDirs: string[];
  pythonDependencyDirs: string[];
  derived: TrackedDerivation[];
  nestedRepos: string[];
  error: string | null;
}

async function scanIgnored(worktree: string, cap: number, derivation: DerivationOptions): Promise<IgnoredScan> {
  const out: IgnoredScan = { secrets: [], packageJsonDirs: [], pythonDependencyDirs: [], derived: [], nestedRepos: [], error: null };
  const files = await git(["ls-files", "--others", "--ignored", "--exclude-standard", "-z"], worktree);
  if (files.code !== 0) return { ...out, error: files.stderr.trim() || `git ls-files exited ${String(files.code)}` };
  const dirs = await git(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], worktree);
  if (dirs.code !== 0) return { ...out, error: dirs.stderr.trim() || `git ls-files --directory exited ${String(dirs.code)}` };
  const verifiedCache: Map<string, boolean> = new Map();
  const undecided: string[] = [];
  try {
    for (const f of files.stdout.split("\0")) {
      if (!f || !looksSecret(f)) continue;
      const dep = await firstDependencyTree(worktree, f, verifiedCache); // before the push: a stat that throws lists neither, as z3 did
      out.secrets.push(f);
      if (dep === null) undecided.push(f);
      else {
        if (dep.kind === "node_modules") {
          if (!out.packageJsonDirs.includes(dep.ownerDir)) out.packageJsonDirs.push(dep.ownerDir);
        } else if (!out.pythonDependencyDirs.includes(dep.rootDir)) {
          out.pythonDependencyDirs.push(dep.rootDir);
        }
      }
    }
    const budget = { left: cap, cap };
    const ignoredDirs = dirs.stdout
      .split("\0")
      .filter((d) => d.endsWith("/"))
      .map((d) => d.slice(0, -1))
      .sort();
    const walkedDirs: string[] = [];
    for (const rel of ignoredDirs) {
      if (walkedDirs.some((parent) => rel === parent || rel.startsWith(`${parent}/`))) continue;
      const dep = await firstNodeModulesTree(worktree, `${rel}/x`, verifiedCache);
      if (dep !== null && isUnderDependencyTree(`${rel}/x`, (dir) => dir === dep.ownerDir)) continue;
      walkedDirs.push(rel);
      await findNestedRepos(worktree, rel, out.nestedRepos, budget, verifiedCache);
    }
    // Beside a tracked file only the link itself is listed, as a file, so the walk above does not meet it.
    for (const rel of dirs.stdout.split("\0")) {
      if (leadsToSwiftPackageRepository(rel) && !out.nestedRepos.includes(rel) && (await fs.lstat(path.join(worktree, rel))).isSymbolicLink()) out.nestedRepos.push(rel);
    }
    out.nestedRepos.sort();
    const checkouts = out.nestedRepos.map((repo) => swiftPackageCheckout(repo)).filter((checkout) => checkout !== null);
    out.derived = await derivedFromTracked(worktree, undecided, git, derivation, checkouts);
  } catch (err) {
    out.error = err instanceof Error ? err.message : String(err);
  }
  return out;
}

export async function newestActivityMs(gitDir: string): Promise<{ ms: number | null; error: string | null }> {
  let newest: number | null = null;
  for (const rel of ["HEAD", "index", path.join("logs", "HEAD")]) {
    try {
      const st = await fs.stat(path.join(gitDir, rel));
      newest = newest === null ? st.mtimeMs : Math.max(newest, st.mtimeMs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return { ms: null, error: `${rel}: ${(err as Error).message}` };
    }
  }
  return newest === null ? { ms: null, error: "no HEAD/index/reflog timestamps found" } : { ms: newest, error: null };
}

export interface WorktreeRemovalFactsOptions {
  walkEntryCap?: number;
  /** Limits for proving which secret-looking files hold only committed content; the defaults are DERIVATION_LIMITS. */
  derivation?: DerivationOptions;
  activity?: (gitDir: string) => Promise<{ ms: number | null; error: string | null }>;
}

/** Bind the inventory and probe snapshot to the removal rule's facts port. */
export function worktreeRemovalFactsReader(
  linked: readonly ListedWorktree[], linkedReal: readonly string[], mainReal: string | null,
  probe: { result: CwdProbeResult | null; error: string | null }, opts: WorktreeRemovalFactsOptions, targetSha: string,
): WorktreeRemovalFactsReader {
  return { read: (worktreePath) => {
    const i = linked.findIndex((w) => w.path === worktreePath);
    const wt = linked[i];
    const real = linkedReal[i];
    if (wt === undefined || real === undefined) {
      throw new Error(`worktreeRemovalFactsReader: unknown linked worktree path ${worktreePath}`);
    }
    return readTreeFacts(wt, real, linkedReal.filter((_, j) => j !== i), mainReal, probe, opts, targetSha);
  } };
}

export async function readTreeFacts(
  wt: ListedWorktree,
  real: string,
  otherReal: readonly string[],
  mainReal: string | null,
  probe: { result: CwdProbeResult | null; error: string | null },
  opts: WorktreeRemovalFactsOptions,
  targetSha: string,
): Promise<WorktreeRemovalFacts> {
  const base = { realPath: real, locked: wt.locked, mainRealPath: mainReal, otherWorktreeRealPaths: otherReal };
  if (wt.prunable !== null) return { ...base, directory: { missing: wt.prunable } };

  const processCwds: PresentTreeFacts["processCwds"] = probe.result === null
    ? { ok: false, error: String(probe.error) }
    : { ok: true, value: [...probe.result.cwds, process.cwd()] };
  const hidden = probe.result?.unplaced;
  const inspectError = probe.result?.processDetailsError;
  const unplaced: PresentTreeFacts["unplaced"] = hidden === undefined && inspectError !== undefined
    ? { ok: false, error: inspectError }
    : { ok: true, value: hidden ?? [] };

  const st = await git(["status", "--porcelain=v1", "--untracked-files=all", "-z"], wt.path);
  // Any stderr (e.g. "could not open directory") means git did not see everything, even at exit 0.
  const status = {
    changedPaths: st.stdout.length > 0 ? st.stdout.split("\0").filter(Boolean).length : 0,
    error: st.code !== 0 || st.stderr.trim() !== "" ? st.stderr.trim() || `git status exited ${String(st.code)}` : null,
  };

  const scan = await scanIgnored(wt.path, opts.walkEntryCap ?? WALK_ENTRY_CAP, opts.derivation ?? {});
  const ignored: PresentTreeFacts["ignored"] = {
    files: scan.secrets,
    packageJsonDirs: scan.packageJsonDirs,
    pythonDependencyDirs: scan.pythonDependencyDirs,
    derived: scan.derived,
    nestedRepos: scan.nestedRepos,
    error: scan.error,
  };

  const flags = await git(["ls-files", "-v", "-z"], wt.path);
  const indexEntries: PresentTreeFacts["indexEntries"] = flags.code !== 0
    ? { ok: false, error: flags.stderr.trim() || `git ls-files -v exited ${String(flags.code)}` }
    : { ok: true, value: flags.stdout.split("\0").filter((e) => e.length > 2).map((e) => ({ tag: e.slice(0, 1), path: e.slice(2) })) };

  let gitDir: PresentTreeFacts["gitDir"];
  const gd = await git(["rev-parse", "--path-format=absolute", "--git-dir"], wt.path);
  if (gd.code !== 0) gitDir = { ok: false, error: gd.stderr.trim() };
  else {
    const dir = gd.stdout.trim();
    const operations = [];
    for (const marker of OPERATION_MARKERS) {
      const present = await fs.stat(path.join(dir, marker)).then(() => true, (e: unknown) => (typeof e === "object" && e !== null && "code" in e && e.code === "ENOENT" ? false : null));
      operations.push({ marker, present });
    }
    gitDir = { ok: true, value: { operations, activity: await (opts.activity ?? newestActivityMs)(dir) } };
  }

  let merge: PresentTreeFacts["merge"];
  const head = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], wt.path);
  if (head.code !== 0) merge = "head-unreadable";
  else {
    const anc = await git(["merge-base", "--is-ancestor", head.stdout.trim(), targetSha], wt.path);
    // Exit 1 is "not an ancestor" only when git was silent: git 2.43 exits 1 while printing
    // "error: Could not read <object>" for a damaged history, which proves nothing either way.
    if (anc.code === 0) merge = "merged";
    else if (anc.code === 1 && anc.stderr.trim() === "") merge = "not-merged";
    else merge = { failed: anc.stderr.trim() || `git merge-base exited ${String(anc.code)}` };
  }
  return { ...base, directory: { present: { processCwds, unplaced, status, ignored, indexEntries, gitDir, merge } } };
}
