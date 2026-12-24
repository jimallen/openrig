// workspaces-o2ic.2: the one rule that decides whether a seat's linked worktree may be removed. Bounded context: seat worktree placement (beside
// the U2 report, worktree-sweep.ts). It was z3's judgement inside packages/cli/src/worktree-sweep.ts (landed 5fd82f2f8, 2026-10-28) and is lifted
// here unchanged, so `rig worktree sweep` and a later automatic removal (o2ic U3, which needs Jim's go) apply the same judgement.
//
// PURE. Facts in, KEEP reasons out: no reason means the tree may be removed. Nothing here runs git, reads the file system or the process table,
// or removes anything; the facts arrive through the WorktreeRemovalFacts port, read by an adapter (the CLI's git and process probes), and the
// removal itself is the caller's, behind its own port (`git worktree remove` without --force).
//
// The rule (z3's safety posture, unchanged): a tree is removable only when it is unlocked, present, not the main checkout, not in use by any
// process, contains no other checkout, has a clean and readable status, has no secret-looking ignored file outside a real dependency tree that is not derived from a tracked file, and no nested repo in an ignored path,
// no hidden index flags, no git operation in progress, is older than the age floor, and its HEAD is an ancestor of the merge target. Every fact
// that could not be read is a KEEP with its reason, never "absent, so proceed". The reasons are listed in this order, with these words: the
// CLI prints them verbatim.

import type { TrackedDerivation } from "./tracked-derivation.js";
import { unplacedText, type UnplacedProcess } from "./unplaced-process.js";

export type KeepCode =
  | "locked"
  | "prunable-missing"
  | "in-use"
  | "in-use-probe-failed"
  /** A process of this user may stand in the tree: it does not show its working directory (workspaces-hsx5w). */
  | "in-use-unknown"
  | "contains-another-worktree"
  | "status-unreadable"
  | "uncommitted-changes"
  | "secret-looking-ignored-file"
  | "ignored-files-unreadable"
  | "nested-repo-in-ignored-path"
  | "hidden-index-flags"
  | "index-flags-unreadable"
  | "operation-in-progress"
  | "head-unreadable"
  | "not-merged"
  | "merge-check-failed"
  | "too-recent"
  | "age-unreadable"
  | "remove-refused"
  | "owner-present"
  /** `--owner` (workspaces-2kk9 U3): the tree's owner marker could not be read, so it is kept and never judged. */
  | "owner-unreadable";

export interface KeepReason {
  code: KeepCode;
  detail: string;
}

/** Files under a git dir whose presence means a git operation is in progress (rebase, merge, cherry-pick, revert, bisect, a sequencer run). */
export const OPERATION_MARKERS = ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "sequencer"] as const;
export type OperationMarker = (typeof OPERATION_MARKERS)[number];

// Ignored files may be deleted (regenerable by git's own definition) EXCEPT anything secret-looking.
// STRICT (Jim, z3 review F2): no template exemption (.env.example etc. are kept too), matched
// case-insensitively on the basename: .env, .env.*, .envrc, *.env, *.pem, *.key, id_rsa*,
// id_ed25519*, .npmrc, .netrc, credentials*, token* except generated output; and anything under a directory named secrets.
const SECRET_BASENAME = [/^\.env($|\.|rc$)/, /\.env$/, /\.(pem|key|p12|pfx|jks)$/, /^id_rsa/, /^id_ed25519/, /^\.npmrc$/, /^\.netrc$/, /^\.pgpass$/, /^credentials/, /^secrets$/];
/** Whether an ignored path (relative, `/`-separated) looks like it holds a secret. */
export function looksSecret(relPath: string): boolean {
  const parts = relPath.toLowerCase().split("/");
  if (parts.slice(0, -1).includes("secrets")) return true;
  const base = parts[parts.length - 1] ?? "";
  if (SECRET_BASENAME.some((re) => re.test(base))) return true;
  // Generated JavaScript, declarations and source maps commonly start with "token"; other token-prefixed files still keep the tree.
  return base.startsWith("token") && !/(?:\.d\.ts|\.js|\.map)$/.test(base);
}

/** Whether a folder with these entries is a bare repository, or the git dir of one, by its shape: it has no .git entry to find it by. */
export function looksLikeBareRepository(entryNames: readonly string[]): boolean {
  return ["HEAD", "objects", "refs"].every((name) => entryNames.includes(name));
}

/** Kinds of real dependency trees whose vendored files and nested repos do not keep a linked worktree. */
export type DependencyTreeKind = "node_modules" | "python-site-packages";

/** A structurally valid dependency-tree root directory and the directory that owns it. */
export interface DependencyTreeCandidate {
  readonly kind: DependencyTreeKind;
  /** Relative `/`-separated path of the dependency-tree root itself (e.g. `app/node_modules`, `.venv/lib/python3.15/site-packages`). */
  readonly rootDir: string;
  /** Relative `/`-separated path that owns the root (parent of `node_modules`, or parent of `lib|lib64` for Python; `""` at worktree root). */
  readonly ownerDir: string;
}

const PYTHON_LIB_SEGMENTS = new Set(["lib", "lib64"]);
// Standard CPython (python3.13) and free-threaded CPython PEP 703 (python3.13t, python3.14t, ...).
const PYTHON_VERSION_SEGMENT = /^python\d+\.\d+t?$/;
const PYTHON_PACKAGES_SEGMENTS = new Set(["site-packages", "dist-packages"]);
const DOTENV_BASENAME = [/^\.env($|\.|rc$)/, /\.env$/];
/** PEP 376 installed-distribution metadata directory basename inside a Python `site-packages`/`dist-packages` root. */
export const PYTHON_DIST_INFO_DIR: RegExp = /^[A-Za-z0-9][A-Za-z0-9._-]*\.dist-info$/;

function isDotEnvBasename(name: string): boolean {
  const lower = name.toLowerCase();
  return DOTENV_BASENAME.some((re) => re.test(lower));
}

/** Whether `relDir` (relative, `/`-separated) has the structural shape of a dependency-tree root:
 *  either `<owner>/node_modules` (or `node_modules`), or `<owner>/(lib|lib64)/python<major>.<minor>[t]/(site-packages|dist-packages)`.
 *  Structure alone never exempts a directory; an adapter must still verify the owning marker (`package.json`, or non-symlink `pyvenv.cfg` / PEP 376 `.dist-info/METADATA`). */
export function dependencyTreeCandidate(relDir: string): DependencyTreeCandidate | null {
  const parts = relDir.split("/");
  const len = parts.length;
  const last = parts[len - 1];
  if (last === "node_modules") {
    return { kind: "node_modules", rootDir: relDir, ownerDir: parts.slice(0, -1).join("/") };
  }
  if (
    len >= 3
    && last !== undefined
    && PYTHON_PACKAGES_SEGMENTS.has(last)
    && PYTHON_VERSION_SEGMENT.test(parts[len - 2] ?? "")
    && PYTHON_LIB_SEGMENTS.has(parts[len - 3] ?? "")
  ) {
    return { kind: "python-site-packages", rootDir: relDir, ownerDir: parts.slice(0, -3).join("/") };
  }
  return null;
}

/** Every structurally valid dependency-tree candidate above `relPath`, outermost first. */
export function dependencyTreeCandidates(relPath: string): DependencyTreeCandidate[] {
  const parts = relPath.split("/");
  const out: DependencyTreeCandidate[] = [];
  for (let i = 1; i < parts.length; i++) {
    const candidate = dependencyTreeCandidate(parts.slice(0, i).join("/"));
    if (candidate !== null) out.push(candidate);
  }
  return out;
}

/** A `node_modules` directory is a real dependency tree only when its parent directory has a package.json; a `node_modules` anywhere else
 *  (config/node_modules/...) is just a directory name and gets no exemption. The directory whose package.json decides whether `relDir`
 *  (relative, `/`-separated) is one: its parent when its last segment is `node_modules`, else null (it cannot be one). */
export function dependencyTreeRootParent(relDir: string): string | null {
  const candidate = dependencyTreeCandidate(relDir);
  return candidate?.kind === "node_modules" ? candidate.ownerDir : null;
}

/** Whether `relDir` is the root of a real dependency tree, given which directories hold a `package.json` and which Python
 *  `site-packages`/`dist-packages` roots carry a verified marker (`pyvenv.cfg` on the owning prefix or a PEP 376 `.dist-info/METADATA`). */
export function isDependencyTreeRoot(
  relDir: string,
  hasPackageJson: (dir: string) => boolean,
  isPythonDependencyRoot: (rootDir: string) => boolean = () => false,
): boolean {
  const candidate = dependencyTreeCandidate(relDir);
  if (candidate === null) return false;
  return candidate.kind === "node_modules" ? hasPackageJson(candidate.ownerDir) : isPythonDependencyRoot(candidate.rootDir);
}

/** The directories whose package.json decides whether `relPath` lies under a real `node_modules` dependency tree: the dependencyTreeRootParent of each
 *  directory above it, outermost first. */
export function dependencyTreeParents(relPath: string): string[] {
  const out: string[] = [];
  for (const candidate of dependencyTreeCandidates(relPath)) {
    if (candidate.kind === "node_modules") out.push(candidate.ownerDir);
  }
  return out;
}

/** Whether `relPath` lies under a real dependency tree (some directory above it is one), given which directories hold a `package.json`
 *  and which Python `site-packages`/`dist-packages` roots carry a verified marker.
 *  A `.env` file placed directly at the root of a Python `site-packages`/`dist-packages` directory is never an installed package and is not exempted (workspaces-a6xt). */
export function isUnderDependencyTree(
  relPath: string,
  hasPackageJson: (dir: string) => boolean,
  isPythonDependencyRoot: (rootDir: string) => boolean = () => false,
): boolean {
  const parts = relPath.split("/");
  for (let i = 1; i < parts.length; i++) {
    const candidate = dependencyTreeCandidate(parts.slice(0, i).join("/"));
    if (candidate === null) continue;
    if (candidate.kind === "node_modules") {
      if (hasPackageJson(candidate.ownerDir)) return true;
      continue;
    }
    if (!isPythonDependencyRoot(candidate.rootDir)) continue;
    const isDirectChild = i === parts.length - 1;
    if (isDirectChild && isDotEnvBasename(parts[parts.length - 1] ?? "")) continue;
    return true;
  }
  return false;
}

/** Where `child` lies with respect to `parent`, in seat worktree placement's one definition of "inside a worktree" (workspaces-j98a): the
 *  removal rule and the sweep report (worktree-sweep.ts) both ask it. Compared segment by segment, so `<tree>/..cache` is inside and `<tree>b`
 *  is not. The adapters hand both paths over canonical (realpath, /proc cwd links); a path that is not (relative, or with a `..` segment, which
 *  no pure function can resolve through a symlink) is "in-doubt", and each caller reads doubt the way that keeps its own answer safe. */
export type PathPlacement = "inside" | "outside" | "in-doubt";

export function pathPlacement(parent: string, child: string): PathPlacement {
  const outer = absoluteSegments(parent);
  const inner = absoluteSegments(child);
  if (outer === null || inner === null) return "in-doubt";
  return outer.length <= inner.length && outer.every((segment, i) => segment === inner[i]) ? "inside" : "outside";
}

/** `child` is `parent` or inside it, reading doubt as inside: for the questions where "inside" keeps something (a process in a tree keeps it
 *  in use and LIVE; a tree holding another checkout is kept). */
export function within(parent: string, child: string): boolean {
  return pathPlacement(parent, child) !== "outside";
}

/** `child` is surely `parent` or inside it, reading doubt as outside: for the questions where "outside" is the safe answer (a tree not surely
 *  under .rig-worktrees is OUTSIDE, which the sweep never touches; an entry holding no tree surely is listed as a STRAY). */
export function surelyWithin(parent: string, child: string): boolean {
  return pathPlacement(parent, child) === "inside";
}

/** An absolute path's segments ("" and "." dropped), or null when the path is relative or has a `..` segment. */
function absoluteSegments(p: string): string[] | null {
  if (!p.startsWith("/")) return null;
  const segments = p.split("/").filter((segment) => segment !== "" && segment !== ".");
  return segments.includes("..") ? null : segments;
}

/** A fact that was read, or why it could not be. */
export type Read<T> = { ok: true; value: T } | { ok: false; error: string };

/** Everything the rule needs about one linked worktree, as the facts port read it. */
export interface WorktreeRemovalFacts {
  /** The canonical path of the tree. */
  realPath: string;
  /** `git worktree lock`ed: its reason ("" when it gave none), or null when unlocked. */
  locked: string | null;
  /** The main checkout's canonical path, when the repo has one. */
  mainRealPath: string | null;
  /** The canonical paths of the repo's other linked worktrees. */
  otherWorktreeRealPaths: readonly string[];
  /** git marked the tree prunable (its directory is gone, with git's reason, "" when none), so nothing inside was read; or the facts read inside. */
  directory: { missing: string } | { present: PresentTreeFacts };
}

/** The facts read inside a tree whose directory exists. */
export interface PresentTreeFacts {
  /** Every process working directory, the caller's own included. */
  processCwds: Read<readonly string[]>;
  /** The processes of this user that do not show their working directory, or why this user's processes could not all be inspected. */
  unplaced: Read<readonly UnplacedProcess[]>;
  /** `git status`: how many changed or untracked paths it listed, and its error when it did not see everything (it may list paths and fail). */
  status: { changedPaths: number; error: string | null };
  /** Ignored paths. `files`: the ignored files (an adapter may pass only the secret-looking ones; the rule keeps a tree for those alone).
   *  `packageJsonDirs`: the dependencyTreeParents of those files that hold a package.json (an adapter may stop at the first one per file, the
   *  order isUnderDependencyTree reads them in). `pythonDependencyDirs`: the verified Python `site-packages`/`dist-packages` root directories
   *  for those files (verified by non-symlink `pyvenv.cfg` on the owning prefix or a PEP 376 `.dist-info/METADATA` inside the root). `nestedRepos`: the bare repositories, SwiftPM's mirrors and the links in their place (swift-package-checkout.ts), and the `.git`
   *  entries found under ignored directories, by a walk that skips verified `node_modules` trees but still walks Python `site-packages`/`dist-packages` (workspaces-a6xt).
   *  `error`: why the scan stopped before it saw everything; the lists then hold what it had found by then, and each still keeps the tree
   *  (like `status`, it may list and fail). */
  ignored: {
    files: readonly string[];
    packageJsonDirs: readonly string[];
    pythonDependencyDirs?: readonly string[];
    /** Those of `files` proved to hold only tracked content (tracked-derivation.ts); one that could not be proved is left out. */
    derived?: readonly TrackedDerivation[];
    nestedRepos: readonly string[];
    error: string | null;
  };
  /** Index entries whose `git ls-files -v` tag is not "H" would be hidden edits; every entry's tag and path. */
  indexEntries: Read<readonly { tag: string; path: string }[]>;
  /** The tree's git dir facts: each operation marker's presence (null: could not be checked) and the newest git activity. */
  gitDir: Read<{ operations: readonly { marker: OperationMarker; present: boolean | null }[]; activity: { ms: number | null; error: string | null } }>;
  /** Whether HEAD is an ancestor of the merge target. */
  merge: "head-unreadable" | "merged" | "not-merged" | { failed: string };
}

/** The policy a sweep runs under: the merge target's name, the age floor (0 disables it) and the clock. */
export interface RemovalPolicy {
  mergeTarget: string;
  olderThanMs: number;
  nowMs: number;
}

/** The facts port: one linked worktree's facts, read by an adapter. */
export interface WorktreeRemovalFactsReader {
  read(worktreePath: string): Promise<WorktreeRemovalFacts>;
}

const firstFive = (items: readonly string[]): string => `${items.slice(0, 5).join(", ")}${items.length > 5 ? ` (+${String(items.length - 5)} more)` : ""}`;

/** The judgement: every KEEP reason that holds, in z3's order. An empty list means the tree may be removed. */
export function removalKeepReasons(facts: WorktreeRemovalFacts, policy: RemovalPolicy): KeepReason[] {
  const reasons: KeepReason[] = [];
  const keep = (code: KeepCode, detail: string): void => void reasons.push({ code, detail });

  if (facts.locked !== null) keep("locked", facts.locked || "locked without a reason");
  if ("missing" in facts.directory) keep("prunable-missing", `${facts.directory.missing || "directory is missing"}; leave to 'git worktree prune'`);
  // Defence in depth: the main checkout must never be removed even if listing order surprises us.
  if (facts.mainRealPath !== null && facts.realPath === facts.mainRealPath) keep("in-use", "this is the main checkout");
  if (!("present" in facts.directory)) return reasons;
  const t = facts.directory.present;

  if (!t.processCwds.ok) keep("in-use-probe-failed", `could not enumerate process working directories: ${t.processCwds.error}`);
  else if (t.processCwds.value.some((c) => within(facts.realPath, c))) keep("in-use", "a running process has its working directory inside this worktree");
  else if (!t.unplaced.ok) keep("in-use-unknown", `the processes of this user could not all be inspected, so one may stand in this worktree: ${t.unplaced.error}`);
  else {
    const maybeInside = t.unplaced.value.filter((p) => p.launchCwd === undefined || within(facts.realPath, p.launchCwd));
    if (maybeInside.length > 0) keep("in-use-unknown", `${unplacedText(maybeInside)}, so one may stand in this worktree`);
  }
  if (facts.otherWorktreeRealPaths.some((other) => within(facts.realPath, other)) || (facts.mainRealPath !== null && within(facts.realPath, facts.mainRealPath))) {
    keep("contains-another-worktree", "removing it would take another checkout with it");
  }

  if (t.status.error !== null) keep("status-unreadable", t.status.error);
  if (t.status.changedPaths > 0) keep("uncommitted-changes", `${String(t.status.changedPaths)} changed or untracked path(s)`);

  if (t.ignored.error !== null) keep("ignored-files-unreadable", t.ignored.error);
  const hasPackageJson = new Set(t.ignored.packageJsonDirs);
  const hasPythonDeps = new Set(t.ignored.pythonDependencyDirs ?? []);
  const derived = new Set((t.ignored.derived ?? []).map((d) => d.file));
  const secrets = t.ignored.files.filter(
    (f) => looksSecret(f) && !derived.has(f) && !isUnderDependencyTree(f, (dir) => hasPackageJson.has(dir), (root) => hasPythonDeps.has(root)),
  );
  if (secrets.length > 0) keep("secret-looking-ignored-file", firstFive(secrets));
  const nested = t.ignored.nestedRepos;
  if (nested.length > 0) keep("nested-repo-in-ignored-path", `${firstFive(nested)}; its files are invisible to git here`);

  // Edits hidden from `git status`: --assume-unchanged ('h') and --skip-worktree ('S') files look clean to status AND to `git worktree remove`.
  if (!t.indexEntries.ok) keep("index-flags-unreadable", t.indexEntries.error);
  else {
    const hidden = t.indexEntries.value.filter((e) => e.tag !== "H").map((e) => `${e.path} [${e.tag}]`);
    if (hidden.length > 0) keep("hidden-index-flags", `${firstFive(hidden)}: assume-unchanged/skip-worktree edits are invisible to git status`);
  }

  if (!t.gitDir.ok) keep("age-unreadable", `git-dir unreadable: ${t.gitDir.error}`);
  else {
    for (const op of t.gitDir.value.operations) {
      if (op.present === null) keep("operation-in-progress", `could not check ${op.marker}`);
      else if (op.present) keep("operation-in-progress", `${op.marker} present`);
    }
    const act = t.gitDir.value.activity;
    if (act.ms === null) keep("age-unreadable", act.error ?? "unknown");
    else if (policy.olderThanMs > 0 && policy.nowMs - act.ms < policy.olderThanMs) {
      keep("too-recent", `last git activity ${String(Math.round((policy.nowMs - act.ms) / 60_000))} minute(s) ago`);
    }
  }

  if (t.merge === "head-unreadable") keep("head-unreadable", "HEAD does not resolve to a commit");
  else if (t.merge === "not-merged") keep("not-merged", `HEAD is not an ancestor of ${policy.mergeTarget} (squash-merged branches cannot be proven merged by git alone)`);
  else if (t.merge !== "merged") keep("merge-check-failed", t.merge.failed);
  return reasons;
}

/** The inbound use case: read one tree's facts through the port and judge them. */
export async function assessWorktreeRemoval(reader: WorktreeRemovalFactsReader, worktreePath: string, policy: RemovalPolicy): Promise<KeepReason[]> {
  return removalKeepReasons(await reader.read(worktreePath), policy);
}
