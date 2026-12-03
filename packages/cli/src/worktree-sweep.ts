// z3 — merged-worktree cleanup. Local, daemon-free: every fact comes from git itself
// (`git worktree list`), so it works for worktrees any seat created, wherever it put them.
//
// Safety posture (read before changing anything):
//  - The only deletion primitive is `git worktree remove <path>` WITHOUT --force. Git refuses
//    dirty (tracked-modified or untracked) and locked worktrees on its own, so it is a second
//    guard behind our own checks. This module never recursive-deletes a path itself.
//  - Every probe that cannot be read yields a KEEP with the reason, never "absent, so proceed".
//  - Merged means: the worktree HEAD is an ancestor of one named target ref (the remote default
//    branch unless --into). A local-only `main` is never guessed: commits merged only into an
//    unpushed local branch would not be safe on any remote.
//  - Branches are left alone; only the checkout directory goes.

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import {
  OPERATION_MARKERS, OWNER_MARKER_FILE, assessWorktreeRemoval, seatOwnsTree, dependencyTreeParents, dependencyTreeRootParent, isDependencyTreeRoot, isUnderDependencyTree, looksSecret, surelyWithin,
  type KeepReason, type PresentTreeFacts, type Read, type WorktreeRemovalFacts, type WorktreeRemovalFactsReader,
} from "@openrig/daemon/worktree-removal";
import { formatWorktreeProcess, hostProcessCwds, type WorktreeProcess } from "@openrig/daemon/worktree-processes";

export type { KeepCode, KeepReason } from "@openrig/daemon/worktree-removal";

export type WorktreeOutcome = "would-remove" | "removed" | "kept";

export interface WorktreeVerdict {
  path: string;
  branch: string | null;
  head: string | null;
  outcome: WorktreeOutcome;
  reasons: KeepReason[];
  /** Best-effort `du -sk` in KiB; informational only, never an input to a decision. */
  sizeKiB: number | null;
  processes?: readonly WorktreeProcess[];
}

export interface RepoReport {
  repo: string;
  mainWorktree: string | null;
  into: string | null;
  intoSha: string | null;
  /** Set when the repo could not be assessed at all; nothing in it was touched. */
  error: string | null;
  worktrees: WorktreeVerdict[];
  unassessedProcesses?: readonly WorktreeProcess[];
}

export interface SweepReport {
  apply: boolean;
  olderThanMs: number;
  /** `--owner`: only this seat's trees were judged (workspaces-2kk9 U3); null for every tree. */
  owner: string | null;
  /** Processes whose cwd could not be read; some may belong to other users. */
  unreadableProcesses: number;
  processDetailsError?: string;
  repos: RepoReport[];
}

export interface CwdProbeResult {
  cwds: string[];
  unreadable: number;
  processes?: readonly WorktreeProcess[];
  processDetailsError?: string;
}

export interface SweepOptions {
  repos: string[];
  into?: string;
  olderThanMs: number;
  apply: boolean;
  /** Only the trees this seat owns: its session name (e.g. build-arch@openrig) or node id, as its owner marker records them (U3). */
  owner?: string;
  /** Injectable for tests. Default reads every process's cwd (/proc on Linux, lsof elsewhere). */
  cwdProbe?: () => Promise<CwdProbeResult>;
  now?: () => number;
  /** Injectable for tests: ignored-path entries the nested-repo walk may visit before failing closed. */
  walkEntryCap?: number;
  /** Injectable for tests; default reads git-dir timestamps. */
  activity?: (gitDir: string) => Promise<{ ms: number | null; error: string | null }>;
}

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function git(args: string[], cwd: string): Promise<GitResult> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[k];
  return new Promise((resolve) => {
    execFile("git", args, { cwd, env, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as NodeJS.ErrnoException).code === "number" ? (err as unknown as { code: number }).code : 127) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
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

export function parseWorktreeList(porcelain: string): ListedWorktree[] {
  const out: ListedWorktree[] = [];
  for (const block of porcelain.split(/\n\n+/)) {
    if (!block.trim()) continue;
    const wt: ListedWorktree = { path: "", head: null, branch: null, bare: false, locked: null, prunable: null };
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) wt.path = line.slice("worktree ".length);
      else if (line.startsWith("HEAD ")) wt.head = line.slice(5);
      else if (line.startsWith("branch ")) wt.branch = line.slice(7).replace(/^refs\/heads\//, "");
      else if (line === "bare") wt.bare = true;
      else if (line === "locked" || line.startsWith("locked ")) wt.locked = line.slice(7);
      else if (line === "prunable" || line.startsWith("prunable ")) wt.prunable = line.slice(9);
    }
    if (wt.path) out.push(wt);
  }
  return out;
}

export function parseDuration(text: string): number {
  const m = /^(\d+)(s|m|h|d)$/.exec(text.trim());
  if (!m) throw new Error(`Invalid duration "${text}": use a number and a unit, e.g. 30m, 24h, 7d (0s disables the age guard).`);
  const n = Number(m[1]);
  return n * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"];
}

export async function realpathOr(p: string): Promise<string> {
  try {
    return await fs.realpath(p);
  } catch {
    return path.resolve(p);
  }
}

/** What running `lsof -d cwd -Fn` produced: its stdout and, if the run errored, the error (exec's `code` is a number for an exit status). */
export interface LsofRun {
  stdout: string;
  error: { code?: unknown; message: string } | null;
}

/** Injectable for tests: the platform and the lsof command runner. The defaults are the real ones. */
export interface CwdProbeDeps {
  platform?: NodeJS.Platform;
  lsof?: () => Promise<LsofRun>;
  /** Injectable for tests: the real runner's stdout buffer limit, so a cut-off listing can be produced cheaply. */
  lsofMaxBuffer?: number;
}

const LSOF_MAX_BUFFER = 64 * 1024 * 1024;

function runLsof(maxBuffer: number): Promise<LsofRun> {
  return new Promise((resolve) => {
    execFile("lsof", ["-d", "cwd", "-Fn"], { maxBuffer }, (err, stdout) => {
      resolve({ stdout: String(stdout), error: err ? { code: (err as NodeJS.ErrnoException).code, message: err.message } : null });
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
    if (res.error.code !== 1) throw new Error(`lsof failed (${String(res.error.code ?? "no exit status")}): ${res.error.message}`);
  }
  const cwds = res.stdout.split("\n").filter((l) => l.startsWith("n/")).map((l) => l.slice(1));
  if (cwds.length === 0) throw new Error("lsof returned no process working directories");
  // unreadable stays 0: lsof prints no record for a process it may not inspect (measured: exit 0, empty stderr, a third of
  // the process table absent), so there is no signal to count. Documented in docs/reference/worktree-sweep.md.
  return { cwds, unreadable: 0 };
}

export async function defaultCwdProbe(deps: CwdProbeDeps = {}): Promise<CwdProbeResult> {
  if ((deps.platform ?? process.platform) === "linux") {
    const cwds: string[] = [];
    let unreadable = 0;
    for (const entry of await fs.readdir("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        cwds.push(await fs.readlink(`/proc/${entry}/cwd`));
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ESRCH") continue; // process exited between readdir and readlink
        unreadable += 1;
      }
    }
    const details = await hostProcessCwds()().catch((err: unknown) => ({ ok: false as const, reason: String(err) }));
    return details.ok ? { cwds, unreadable, processes: details.processes } : { cwds, unreadable, processes: "processes" in details ? details.processes : undefined, processDetailsError: details.reason };
  }
  const result = await lsofCwdProbe(deps.lsof ?? (() => runLsof(deps.lsofMaxBuffer ?? LSOF_MAX_BUFFER)));
  if (deps.platform || deps.lsof) return result;
  const details = await hostProcessCwds()().catch((err: unknown) => ({ ok: false as const, reason: String(err) }));
  return details.ok ? { ...result, processes: details.processes } : { ...result, processes: "processes" in details ? details.processes : undefined, processDetailsError: details.reason };
}

async function dirSizeKiB(dir: string): Promise<number | null> {
  return new Promise((resolve) => {
    execFile("du", ["-sk", dir], (err, stdout) => {
      if (err && !stdout) return resolve(null);
      const n = Number(String(stdout).split(/\s+/)[0]);
      resolve(Number.isFinite(n) ? n : null);
    });
  });
}

// The secret-looking rule is the domain's (looksSecret, domain/worktree-removal.ts); re-exported for existing importers.
export { looksSecret };

// The dependency-tree exemption is the domain's (dependencyTreeRootParent, isDependencyTreeRoot, dependencyTreeParents, isUnderDependencyTree):
// this adapter only stats the package.json files it names, and asks it. A stat error other than ENOENT throws (caller keeps the worktree).
async function hasPackageJson(worktree: string, relDir: string): Promise<boolean> {
  try {
    return (await fs.stat(path.join(worktree, relDir, "package.json"))).isFile();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

/** The first of `rel`'s dependencyTreeParents that holds a package.json, in the order the rule reads them, or null. */
async function firstPackageJsonParent(worktree: string, rel: string): Promise<string | null> {
  for (const parent of dependencyTreeParents(rel)) if (await hasPackageJson(worktree, parent)) return parent;
  return null;
}

export const WALK_ENTRY_CAP = 500_000;

/** Finds `.git` entries under an ignored directory; git's own listing does not descend into nested repos. */
async function findNestedRepos(worktree: string, relDir: string, found: string[], budget: { left: number; cap: number }): Promise<void> {
  const entries = await fs.readdir(path.join(worktree, relDir), { withFileTypes: true });
  for (const e of entries) {
    if (--budget.left < 0) throw new Error(`more than ${budget.cap} entries under ignored paths`);
    const rel = `${relDir}/${e.name}`;
    if (e.name === ".git") found.push(rel);
    else if (e.isDirectory()) {
      const parent = dependencyTreeRootParent(rel); // stats only a node_modules' parent, as z3 did
      const has = parent !== null && (await hasPackageJson(worktree, parent));
      if (isDependencyTreeRoot(rel, (dir) => has && dir === parent)) continue;
      await findNestedRepos(worktree, rel, found, budget);
    }
  }
}

// The facts adapter reads package.json only for secret-looking files (the rule's predicate): a non-secret ignored file can never keep a
// tree, and reading for every one would turn a stat error on any of them into a refusal z3 never made.
interface IgnoredScan {
  secrets: string[];
  packageJsonDirs: string[];
  nestedRepos: string[];
  error: string | null;
}

async function scanIgnored(worktree: string, cap: number): Promise<IgnoredScan> {
  const out: IgnoredScan = { secrets: [], packageJsonDirs: [], nestedRepos: [], error: null };
  const files = await git(["ls-files", "--others", "--ignored", "--exclude-standard", "-z"], worktree);
  if (files.code !== 0) return { ...out, error: files.stderr.trim() || `git ls-files exited ${files.code}` };
  const dirs = await git(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], worktree);
  if (dirs.code !== 0) return { ...out, error: dirs.stderr.trim() || `git ls-files --directory exited ${dirs.code}` };
  try {
    for (const f of files.stdout.split("\0")) {
      if (!f || !looksSecret(f)) continue;
      const parent = await firstPackageJsonParent(worktree, f); // before the push: a stat that throws lists neither, as z3 did
      out.secrets.push(f);
      if (parent !== null && !out.packageJsonDirs.includes(parent)) out.packageJsonDirs.push(parent);
    }
    const budget = { left: cap, cap };
    for (const d of dirs.stdout.split("\0")) {
      if (!d.endsWith("/")) continue;
      const rel = d.slice(0, -1);
      const parent = await firstPackageJsonParent(worktree, rel + "/x");
      if (isUnderDependencyTree(rel + "/x", (dir) => dir === parent)) continue;
      await findNestedRepos(worktree, rel, out.nestedRepos, budget);
    }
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

export async function resolveTarget(repo: string, into: string | undefined): Promise<{ ref: string; sha: string } | { error: string }> {
  let ref = into;
  if (!ref) {
    const head = await git(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], repo);
    ref = head.code === 0 ? head.stdout.trim() : undefined;
    if (!ref) {
      return {
        error:
          "cannot determine the merge target: refs/remotes/origin/HEAD is not set. Pass --into <ref> (for example origin/main); a local branch is never guessed.",
      };
    }
  }
  const sha = await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], repo);
  if (sha.code !== 0 || !sha.stdout.trim()) return { error: `merge target "${ref}" does not resolve to a commit` };
  return { ref, sha: sha.stdout.trim() };
}

/** The facts port's adapter for one linked worktree: git and the process table, read the way z3 read them. `rig worktree gc` reads through it too. */
/** workspaces-2kk9 U3: every linked tree's owner marker, by the tree path git lists, read from <git-common-dir>/worktrees/<id>: its `gitdir`
 *  file names the tree (`<tree>/.git`, as `git worktree list` prints it) and the shim's marker sits beside it. Reading the admin dirs, not the
 *  trees, finds the marker of a tree whose directory is gone. A marker that could not be read is that tree's error; a failed listing is every
 *  tree's (ownerMarkerOf). */
export async function readOwnerMarkers(commonDir: string): Promise<Read<Map<string, Read<string | null>>>> {
  const admin = path.join(commonDir, "worktrees");
  let ids: string[];
  try {
    ids = await fs.readdir(admin);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, value: new Map() };
    return { ok: false, error: `${admin} could not be listed: ${err instanceof Error ? err.message : String(err)}` };
  }
  const markers = new Map<string, Read<string | null>>();
  for (const id of ids) {
    const dir = path.join(admin, id);
    let tree: string;
    try {
      tree = path.dirname(path.resolve(dir, (await fs.readFile(path.join(dir, "gitdir"), "utf8")).trim()));
    } catch {
      continue; // not a worktree admin dir git lists: git worktree list names no tree from it
    }
    try {
      markers.set(tree, { ok: true, value: await fs.readFile(path.join(dir, OWNER_MARKER_FILE), "utf8") });
    } catch (err) {
      markers.set(tree, (err as NodeJS.ErrnoException).code === "ENOENT"
        ? { ok: true, value: null }
        : { ok: false, error: `${path.join(dir, OWNER_MARKER_FILE)}: ${err instanceof Error ? err.message : String(err)}` });
    }
  }
  return { ok: true, value: markers };
}

/** One tree's owner marker from readOwnerMarkers: a tree no admin dir names is unreadable, never "unmarked". */
export function ownerMarkerOf(markers: Read<Map<string, Read<string | null>>>, treePath: string): Read<string | null> {
  if (!markers.ok) return markers;
  return markers.value.get(treePath) ?? { ok: false, error: "no worktree admin dir names this tree" };
}

export async function readTreeFacts(
  wt: ListedWorktree,
  real: string,
  otherReal: readonly string[],
  mainReal: string | null,
  probe: { result: CwdProbeResult | null; error: string | null },
  opts: SweepOptions,
  targetSha: string,
): Promise<WorktreeRemovalFacts> {
  const base = { realPath: real, locked: wt.locked, mainRealPath: mainReal, otherWorktreeRealPaths: otherReal };
  if (wt.prunable !== null) return { ...base, directory: { missing: wt.prunable } };

  const processCwds: PresentTreeFacts["processCwds"] = probe.result === null
    ? { ok: false, error: String(probe.error) }
    : { ok: true, value: [...probe.result.cwds, process.cwd()] };

  const st = await git(["status", "--porcelain=v1", "--untracked-files=all", "-z"], wt.path);
  // Any stderr (e.g. "could not open directory") means git did not see everything, even at exit 0.
  const status = {
    changedPaths: st.stdout.length > 0 ? st.stdout.split("\0").filter(Boolean).length : 0,
    error: st.code !== 0 || st.stderr.trim() !== "" ? st.stderr.trim() || `git status exited ${st.code}` : null,
  };

  const scan = await scanIgnored(wt.path, opts.walkEntryCap ?? WALK_ENTRY_CAP);
  const ignored: PresentTreeFacts["ignored"] = { files: scan.secrets, packageJsonDirs: scan.packageJsonDirs, nestedRepos: scan.nestedRepos, error: scan.error };

  const flags = await git(["ls-files", "-v", "-z"], wt.path);
  const indexEntries: PresentTreeFacts["indexEntries"] = flags.code !== 0
    ? { ok: false, error: flags.stderr.trim() || `git ls-files -v exited ${flags.code}` }
    : { ok: true, value: flags.stdout.split("\0").filter((e) => e.length > 2).map((e) => ({ tag: e[0]!, path: e.slice(2) })) };

  let gitDir: PresentTreeFacts["gitDir"];
  const gd = await git(["rev-parse", "--path-format=absolute", "--git-dir"], wt.path);
  if (gd.code !== 0) gitDir = { ok: false, error: gd.stderr.trim() };
  else {
    const dir = gd.stdout.trim();
    const operations = [];
    for (const marker of OPERATION_MARKERS) {
      const present = await fs.stat(path.join(dir, marker)).then(() => true, (e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? false : null));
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
    else merge = { failed: anc.stderr.trim() || `git merge-base exited ${anc.code}` };
  }
  return { ...base, directory: { present: { processCwds, status, ignored, indexEntries, gitDir, merge } } };
}

async function sweepRepo(
  repoArg: string,
  opts: SweepOptions,
  probe: { result: CwdProbeResult | null; error: string | null },
  seenCommonDirs: Set<string>,
): Promise<RepoReport | null> {
  const repo = path.resolve(repoArg);
  const report: RepoReport = { repo, mainWorktree: null, into: null, intoSha: null, error: null, worktrees: [] };

  const common = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], repo);
  if (common.code !== 0) {
    report.error = `not a readable git repository: ${common.stderr.trim() || `git exited ${common.code}`}`;
    return report;
  }
  const commonDir = await realpathOr(common.stdout.trim());
  if (seenCommonDirs.has(commonDir)) return null; // two --repo args naming the same repository
  seenCommonDirs.add(commonDir);

  const list = await git(["worktree", "list", "--porcelain"], repo);
  if (list.code !== 0) {
    report.error = `git worktree list failed: ${list.stderr.trim() || `exit ${list.code}`}`;
    return report;
  }
  const listed = parseWorktreeList(list.stdout);
  const main = listed[0];
  if (main && !main.bare) report.mainWorktree = main.path;

  // F3: run everything from the MAIN checkout (or the git dir of a bare repo), never from a linked
  // worktree the caller named: that one may itself be removed mid-sweep, taking the cwd with it.
  const home = main && !main.bare ? main.path : commonDir;
  const target = await resolveTarget(home, opts.into);
  if ("error" in target) {
    report.error = target.error;
    const paths = await Promise.all(listed.slice(1).map((tree) => realpathOr(tree.path)));
    report.unassessedProcesses = probe.result?.processes?.filter((p) => paths.some((tree) => surelyWithin(tree, p.cwd)));
    return report;
  }
  report.into = target.ref;
  report.intoSha = target.sha;

  const linked = listed.slice(1);
  const linkedReal = await Promise.all(linked.map((w) => realpathOr(w.path)));
  const mainReal = main ? await realpathOr(main.path) : null;
  const now = (opts.now ?? Date.now)();

  // The git and process probes are the adapter of the rule's facts port (workspaces-o2ic.2); the judgement is the domain's.
  const reader: WorktreeRemovalFactsReader = {
    read: (worktreePath) => {
      const i = linked.findIndex((w) => w.path === worktreePath);
      return readTreeFacts(linked[i]!, linkedReal[i]!, linkedReal.filter((_, j) => j !== i), mainReal, probe, opts, target.sha);
    },
  };
  const policy = { mergeTarget: target.ref, olderThanMs: opts.olderThanMs, nowMs: now };
  const markers = opts.owner === undefined ? null : await readOwnerMarkers(commonDir);

  for (let i = 0; i < linked.length; i++) {
    const wt = linked[i]!;
    if (opts.owner !== undefined && markers !== null) {
      const ownership = seatOwnsTree(ownerMarkerOf(markers, wt.path), opts.owner);
      if ("unreadable" in ownership) {
        report.worktrees.push({ path: wt.path, branch: wt.branch, head: wt.head, outcome: "kept", sizeKiB: null,
          reasons: [{ code: "owner-unreadable", detail: `its owner marker could not be read, so whether ${opts.owner} owns it is unknown: ${ownership.unreadable}` }] });
        continue;
      }
      if (!ownership.owned) continue;
    }
    const reasons: KeepReason[] = await assessWorktreeRemoval(reader, wt.path, policy);
    const dirExists = wt.prunable === null;

    const verdict: WorktreeVerdict = {
      path: wt.path,
      branch: wt.branch,
      head: wt.head,
      outcome: reasons.length === 0 ? "would-remove" : "kept",
      reasons,
      sizeKiB: dirExists ? await dirSizeKiB(wt.path) : null,
      ...(probe.result?.processes ? { processes: probe.result.processes.filter((p) => surelyWithin(linkedReal[i]!, p.cwd)) } : {}),
    };

    if (verdict.outcome === "would-remove" && opts.apply) {
      const rm = await git(["worktree", "remove", wt.path], home); // never --force
      if (rm.code === 0) verdict.outcome = "removed";
      else {
        verdict.outcome = "kept";
        verdict.reasons.push({ code: "remove-refused", detail: rm.stderr.trim() || `git worktree remove exited ${rm.code}` });
      }
    }
    report.worktrees.push(verdict);
  }
  return report;
}

export async function sweepWorktrees(opts: SweepOptions): Promise<SweepReport> {
  let result: CwdProbeResult | null = null;
  let error: string | null = null;
  try {
    result = await (opts.cwdProbe ?? defaultCwdProbe)();
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  const probe = { result, error };
  const seen = new Set<string>();
  const repos: RepoReport[] = [];
  for (const r of opts.repos) {
    const rep = await sweepRepo(r, opts, probe, seen);
    if (rep) repos.push(rep);
  }
  return { apply: opts.apply, olderThanMs: opts.olderThanMs, owner: opts.owner ?? null, unreadableProcesses: result?.unreadable ?? 0, ...(result?.processDetailsError ? { processDetailsError: result.processDetailsError } : {}), repos };
}

/** The header's note when `--owner` narrowed the run (U3): every other tree is left out of the report and out of any removal. */
export function ownerScope(owner: string | null): string {
  return owner === null ? "" : `, only trees whose owner marker names ${owner}`;
}

export function renderSweepReport(report: SweepReport): string {
  const lines: string[] = [];
  lines.push((report.apply ? "rig worktree sweep: APPLY" : "rig worktree sweep: DRY RUN (nothing removed)") + ownerScope(report.owner));
  if (report.processDetailsError) lines.push(`warning: process identities could not be inspected: ${report.processDetailsError}`);
  if (report.unreadableProcesses > 0) {
    lines.push(`note: ${report.unreadableProcesses} process working directories were unreadable (including other users); in-use is judged from the rest.`);
  }
  let removable = 0;
  let removed = 0;
  let kept = 0;
  let freeableKiB = 0;
  for (const repo of report.repos) {
    lines.push("", `${repo.repo}${repo.into ? `  (merged = ancestor of ${repo.into} @ ${repo.intoSha?.slice(0, 8)})` : ""}`);
    if (repo.error) {
      lines.push(`  SKIPPED: ${repo.error}`);
      for (const p of repo.unassessedProcesses ?? []) lines.push(`         - ${formatWorktreeProcess(p)} (check start time and parent before stopping)`);
      continue;
    }
    if (repo.worktrees.length === 0) lines.push(report.owner === null ? "  no linked worktrees" : `  no linked worktrees owned by ${report.owner}`);
    for (const w of repo.worktrees) {
      const size = w.sizeKiB === null ? "" : ` [${(w.sizeKiB / 1024).toFixed(0)} MiB]`;
      const label = w.outcome === "kept" ? "KEEP  " : w.outcome === "removed" ? "REMOVED" : "REMOVE ";
      lines.push(`  ${label} ${w.path}${w.branch ? ` (${w.branch})` : " (detached)"}${size}`);
      for (const r of w.reasons) lines.push(`         - ${r.code}: ${r.detail}`);
      for (const p of w.processes ?? []) lines.push(`         - ${formatWorktreeProcess(p)} (check start time and parent before stopping)`);
      if (w.outcome === "kept") kept += 1;
      else if (w.outcome === "removed") removed += 1;
      else removable += 1;
      if (w.outcome !== "kept") freeableKiB += w.sizeKiB ?? 0;
    }
  }
  lines.push("");
  lines.push(
    report.apply
      ? `removed ${removed}, kept ${kept} (${(freeableKiB / 1024).toFixed(0)} MiB freed, best-effort). Branches were left in place.`
      : `${removable} would be removed, ${kept} kept (${(freeableKiB / 1024).toFixed(0)} MiB reclaimable, best-effort). Re-run with --apply to remove.`,
  );
  return lines.join("\n");
}
