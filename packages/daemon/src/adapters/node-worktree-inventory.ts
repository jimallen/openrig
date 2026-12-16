// workspaces-o2ic U2: the node implementation of the worktree sweep's WorktreeInventory port (domain/worktree-sweep-service.ts). It reads git and
// the file system and judges nothing: the classes are the domain core's (domain/worktree-sweep.ts). Read only: every git command here is a read
// (`rev-parse`, `worktree list`, `status`), run with GIT_OPTIONAL_LOCKS=0 so a status never refreshes another seat's index, and
// bounded, so a hung git cannot hold a sweep open.
import { execFile } from "node:child_process";
import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  OWNER_MARKER_FILE,
  RIG_WORKTREES_DIR,
  SWEEP_EXCLUDE_BRANCH_CONFIG_KEY,
  validateSweepExcludeBranchGlob,
  type RepoListing,
  type WorktreeFacts,
} from "../domain/worktree-sweep.js";
import type { WorktreeInventory, WorktreeListOptions } from "../domain/worktree-sweep-service.js";

const execFileAsync = promisify(execFile);

/** The longest one git read may take. */
export const WORKTREE_GIT_TIMEOUT_MS = 15_000;
const WORKTREE_FACTS_CONCURRENCY = 8;
const MAX_BUFFER = 64 * 1024 * 1024;

async function git(dir: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", dir, ...args], {
    encoding: "utf8", timeout: WORKTREE_GIT_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: MAX_BUFFER,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  });
  return stdout;
}

/** git's answer for a directory that is in no repository (or does not exist): not an error, just no repo. */
function isNotARepo(err: unknown): boolean {
  const stderr = (err as { stderr?: unknown }).stderr;
  const text = `${typeof stderr === "string" ? stderr : ""} ${err instanceof Error ? err.message : ""}`;
  return /not a git repository|cannot change to|No such file or directory/i.test(text);
}

interface PorcelainTree { path: string; head: string | null; branch: string | null; bare: boolean; locked: boolean; prunable: boolean }

/** `git worktree list --porcelain -z`: attributes end in NUL, and an empty attribute ends a record. */
export function parseWorktreePorcelain(text: string): PorcelainTree[] {
  const trees: PorcelainTree[] = [];
  let cur: PorcelainTree | null = null;
  for (const field of text.split("\0")) {
    if (field === "") {
      if (cur) trees.push(cur);
      cur = null;
      continue;
    }
    if (field.startsWith("worktree ")) {
      if (cur) trees.push(cur);
      cur = { path: field.slice(9), head: null, branch: null, bare: false, locked: false, prunable: false };
    } else if (cur) {
      if (field.startsWith("HEAD ")) cur.head = field.slice(5);
      else if (field.startsWith("branch ")) cur.branch = field.slice(7).replace(/^refs\/heads\//, "");
      else if (field === "bare") cur.bare = true;
      else if (field === "locked" || field.startsWith("locked ")) cur.locked = true;
      else if (field === "prunable" || field.startsWith("prunable ")) cur.prunable = true;
    }
  }
  if (cur) trees.push(cur);
  return trees;
}

/** Entries of `git status --porcelain=v1 -z`: a rename or copy carries its source as one more NUL field. */
export function countStatusEntries(text: string): number {
  const fields = text.split("\0");
  let n = 0;
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (f === undefined || f.length < 3) continue;
    n++;
    if (f.startsWith("R") || f.startsWith("C")) i++;
  }
  return n;
}

async function isValidGitDir(dir: string): Promise<boolean> {
  try {
    const head = await stat(path.join(dir, "HEAD"));
    if (!head.isFile()) return false;
    const commondir = await stat(path.join(dir, "commondir")).catch(() => null);
    if (commondir?.isFile()) return true;
    const objects = await stat(path.join(dir, "objects")).catch(() => null);
    return objects?.isDirectory() === true;
  } catch {
    return false;
  }
}

/** Fast-path `.git` pointer reader: returns the canonical validated gitdir when `.git` is a valid single-line pointer file, or null to fall back to `git rev-parse`. */
export async function resolveGitDirFromPointer(treePath: string): Promise<string | null> {
  const canonicalTreePath = await canonical(treePath);
  try {
    const pointer = await readFile(path.join(canonicalTreePath, ".git"), "utf8");
    const singleLine = pointer.replace(/\r?\n$/, "");
    if (!singleLine.includes("\n") && !singleLine.includes("\r")) {
      const match = /^gitdir:[ \t]*(.+)$/.exec(singleLine);
      if (match?.[1]) {
        const candidate = path.resolve(canonicalTreePath, match[1]);
        if (await isValidGitDir(candidate)) {
          return await canonical(candidate);
        }
      }
    }
  } catch {
    // Directory .git, unreadable pointer, or non-standard layout: fall back to git itself.
  }
  return null;
}

/** Resolve a worktree's canonical gitdir from its `.git` pointer file when valid, avoiding per-tree `git rev-parse` spawns; fall back to git on any non-pointer, invalid gitdir, or error. */
export async function resolveWorktreeGitDir(treePath: string): Promise<string> {
  const fromPointer = await resolveGitDirFromPointer(treePath);
  if (fromPointer !== null) return fromPointer;
  return canonical((await git(await canonical(treePath), ["rev-parse", "--path-format=absolute", "--git-dir"])).trim());
}

/** Map items with bounded concurrency, preserving input order, stopping queued work on first error, and draining all in-flight calls before rejecting. */
export async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const out: R[] = new Array<R>(items.length);
  const queue = items.entries();
  const state: { failed: boolean; firstError: unknown } = { failed: false, firstError: undefined };
  const hasFailed = (): boolean => state.failed;
  const workers = Array.from({ length: workerCount }, async () => {
    while (!hasFailed()) {
      const step = queue.next();
      if (step.done) break;
      const [index, item] = step.value;
      try {
        out[index] = await fn(item);
      } catch (err) {
        if (!hasFailed()) {
          state.failed = true;
          state.firstError = err;
        }
        break;
      }
    }
  });
  await Promise.all(workers);
  if (hasFailed()) throw state.firstError;
  return out;
}

async function factsOf(tree: PorcelainTree, opts?: WorktreeListOptions): Promise<WorktreeFacts> {
  const facts: WorktreeFacts = {
    // Canonical, as the main work tree is and as /proc's cwd links are, so a repo reached through a symlink still compares inside itself.
    path: await canonical(tree.path), prunable: tree.prunable, locked: tree.locked, branch: tree.branch, head: tree.head,
    dirtyEntries: null, ownerMarker: null, factError: null,
  };
  if (tree.prunable) return facts;
  const errors: string[] = [];
  try {
    const gitDir = await resolveWorktreeGitDir(facts.path);
    facts.ownerMarker = await readFile(path.join(gitDir, OWNER_MARKER_FILE), "utf8").catch((err: unknown) => {
      if ((typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT")) return null;
      throw err;
    });
  } catch (err) {
    errors.push(`owner marker: ${short(err)}`);
  }
  if (!opts?.includeStatus || opts.includeStatus(facts)) {
    try {
      facts.dirtyEntries = countStatusEntries(await git(tree.path, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"]));
    } catch (err) {
      errors.push(`status: ${short(err)}`);
    }
  }
  if (errors.length) facts.factError = errors.join("; ");
  return facts;
}

async function canonical(p: string): Promise<string> {
  return realpath(p).catch(() => path.resolve(p));
}

/** The ref the repo's origin/HEAD names (`origin/main`), as `rig worktree gc` resolves its default target; null when it is not set
 *  (`git symbolic-ref --quiet` exits 1 and prints nothing). Any other failure rejects: never a silent "no target". */
async function originHead(cwd: string): Promise<string | null> {
  try {
    return (await git(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])).trim() || null;
  } catch (err) {
    if ((err as { code?: unknown }).code === 1) return null;
    throw err;
  }
}

/** Resolve the owner-configured local integration branch, or retain origin/HEAD when unset. */
async function mergeTarget(cwd: string): Promise<{ target: string | null; error?: string }> {
  let raw: string;
  try {
    raw = await git(cwd, ["config", "--local", "--null", "--get-all", "openrig.integrationBranch"]);
  } catch (err) {
    if ((err as { code?: unknown }).code === 1) return { target: await originHead(cwd) };
    return { target: null, error: "could not read openrig.integrationBranch" };
  }
  const values = raw.split("\0");
  if (values.at(-1) === "") values.pop();
  if (values.length !== 1 || !values[0]) return { target: null, error: "openrig.integrationBranch must name one local branch" };
  const branch = values[0];
  if (branch.startsWith("-")) return { target: null, error: "openrig.integrationBranch must name a local branch" };
  try {
    await git(cwd, ["check-ref-format", `refs/heads/${branch}`]);
    await git(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `refs/heads/${branch}^{commit}`]);
    const resolved = (await git(cwd, ["rev-parse", "--verify", "--quiet", "--symbolic-full-name", "--end-of-options", branch])).trim();
    if (resolved !== `refs/heads/${branch}`) return { target: null, error: "openrig.integrationBranch is ambiguous as a short ref" };
  } catch {
    return { target: null, error: "could not validate openrig.integrationBranch as an existing local branch at a commit" };
  }
  return { target: branch };
}

/** Read and validate per-repo branch exclusion globs from local Git config (`openrig.sweepExcludeBranch`).
 *  Unset returns no globs and no error; unreadable or invalid values fail closed (no exclusions + named error). */
async function sweepExcludeBranches(cwd: string): Promise<{ globs: readonly string[]; error?: string }> {
  let raw: string;
  try {
    raw = await git(cwd, ["config", "--local", "--null", "--get-all", SWEEP_EXCLUDE_BRANCH_CONFIG_KEY]);
  } catch (err) {
    if ((err as { code?: unknown }).code === 1) return { globs: [] };
    return { globs: [], error: `could not read ${SWEEP_EXCLUDE_BRANCH_CONFIG_KEY}` };
  }
  const values = raw.split("\0");
  if (values.at(-1) === "") values.pop();
  const globs: string[] = [];
  const seen: Set<string> = new Set();
  for (const value of values) {
    const reason = validateSweepExcludeBranchGlob(value);
    if (reason !== null) {
      return { globs: [], error: `invalid ${SWEEP_EXCLUDE_BRANCH_CONFIG_KEY}: ${reason}` };
    }
    if (!seen.has(value)) {
      seen.add(value);
      globs.push(value);
    }
  }
  return { globs };
}

/** The node adapter. */
export function nodeWorktreeInventory(): WorktreeInventory {
  return {
    async repoOf(cwd) {
      let commonDir: string;
      let porcelain: string;
      try {
        commonDir = (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
        porcelain = await git(cwd, ["worktree", "list", "--porcelain", "-z"]);
      } catch (err) {
        if (isNotARepo(err)) return null;
        throw err;
      }
      const main = parseWorktreePorcelain(porcelain)[0];
      if (!main || main.bare) return null;
      const target = await mergeTarget(cwd);
      const exclude = await sweepExcludeBranches(cwd);
      return {
        commonDir: await canonical(commonDir),
        mainWorktree: await canonical(main.path),
        mergeTarget: target.target,
        ...(target.error ? { mergeTargetError: target.error } : {}),
        ...(exclude.globs.length ? { sweepExcludeBranches: exclude.globs } : {}),
        ...(exclude.error ? { sweepExcludeBranchError: exclude.error } : {}),
      };
    },
    async list(repo, opts) {
      const trees = parseWorktreePorcelain(await git(repo.mainWorktree, ["worktree", "list", "--porcelain", "-z"])).slice(1).filter((t) => !t.bare);
      const facts = await mapBounded(trees, WORKTREE_FACTS_CONCURRENCY, (tree) => factsOf(tree, opts));
      const root = path.join(repo.mainWorktree, RIG_WORKTREES_DIR);
      const entries = await readdir(root, { withFileTypes: true }).catch((err: unknown) => {
        if ((typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT")) return [];
        throw err;
      });
      // Only directories can be stray worktree folders. Git-listed trees are read separately above.
      const names = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
      const namedEntries = await Promise.all(names.map(async (name) => ({ name, canonicalPath: await canonical(path.join(root, name)) })));
      const rigWorktreeEntries = namedEntries.map((entry) => entry.canonicalPath);
      // For dot-prefixed entries, record those proved to carry no `.git` file/dir (ENOENT only; any `.git` or unreadable stat stays STRAY).
      const hasDotEntries = namedEntries.some((entry) => entry.name.startsWith("."));
      const nonGitDotEntries: string[] = [];
      for (const { name, canonicalPath } of namedEntries) {
        if (!name.startsWith(".")) continue;
        const hasNoGit = await lstat(path.join(root, name, ".git")).then(
          () => false,
          (err: unknown) => (typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT"),
        );
        if (hasNoGit) nonGitDotEntries.push(canonicalPath);
      }
      return { trees: facts, rigWorktreeEntries, ...(hasDotEntries ? { nonGitDotEntries } : {}) } satisfies RepoListing;
    },
  };
}

function short(err: unknown): string {
  const stderr = (err as { stderr?: unknown }).stderr;
  const text = typeof stderr === "string" && stderr.trim() ? stderr.trim() : err instanceof Error ? err.message : String(err);
  const [firstLine = ""] = text.split("\n");
  return firstLine.slice(0, 200);
}
