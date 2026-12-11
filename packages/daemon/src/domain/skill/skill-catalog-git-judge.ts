// workspaces-7c2: the managed skill catalog's git judgement, as a domain core. It decides whether another user could change the
// catalog's git directory (workspaces-g9q); it reads the world only through outbound ports: the path judge (PathJudgeIo: lstat,
// realpath, uid), CatalogRepositoryReads (what git says the git directory is) and CatalogTreeReads (the file system's plain answers).
// The node implementations are adapters (src/adapters/skill-catalog-git-reads.ts, skill-catalog-tree-reads.ts), handed in by the
// composition root (startup.ts) and by the CLI. Domain tests drive this core through in-memory fakes of the ports.
import nodePath from "node:path";
import { unprotectedChainProblem, type PathJudgeIo } from "../provider/codex/codex-mcp-servers.js";
import type { CatalogRepositoryReads } from "./skill-catalog-repository-reads.js";
import type { CatalogTreeReads } from "./skill-catalog-tree-reads.js";

export const CATALOG_GIT_FIX: string = "Remove group and other write access in the catalog's git directory and every folder above it (chmod -R go-w <git directory>),"
  + " keep them owned by you or root, and remove any link inside it; the same for an object store it borrows (objects/info/alternates).";

/** Where the catalog's git directory is, as git itself resolves it (a linked worktree's `gitdir:` file, GIT_DIR and the like
 *  included). "none" only when git says the root is not in a repository and no folder from the root up holds a `.git` entry;
 *  every other failure is "unresolved" (verify-sec2 F2: a malformed config another user wrote must not read as "no repository"). */
export type CatalogGitDirs =
  | { kind: "repository"; gitDir: string; commonDir: string }
  | { kind: "none" }
  | { kind: "unresolved"; why: string };

export function catalogGitDirsWith(catalogRoot: string, git: CatalogRepositoryReads, tree: CatalogTreeReads): CatalogGitDirs {
  const answer = git.gitDirectories(catalogRoot);
  if (answer.kind === "answered") {
    const [gitDir, commonDir] = answer.stdout.trim().split("\n");
    return gitDir && commonDir ? { kind: "repository", gitDir, commonDir } : { kind: "unresolved", why: "git named no git directory" };
  }
  const stderr = answer.stderr.trim();
  if (/^fatal: not a git repository\b/m.test(stderr) && !gitEntryAtOrAbove(catalogRoot, tree)) return { kind: "none" };
  return { kind: "unresolved", why: stderr.split("\n")[0] || answer.message };
}

/** Whether the root or a folder above it holds a `.git` entry: then git's "not a git repository" means a repository it cannot read. */
function gitEntryAtOrAbove(catalogRoot: string, tree: CatalogTreeReads): boolean {
  let dir: string;
  try { dir = tree.realpath(catalogRoot); } catch { return false; }
  for (;;) {
    if (tree.hasEntry(nodePath.join(dir, ".git"))) return true;
    const up = nodePath.dirname(dir);
    if (up === dir) return false;
    dir = up;
  }
}

/** Whether the real path `real` lies at or below the OpenRig home's real path (a home that does not resolve holds nothing). */
export function insideRealHome(real: string, openrigHome: string, io: PathJudgeIo): boolean {
  let home: string;
  try { home = io.realpath(openrigHome); } catch { return false; }
  const rel = nodePath.relative(home, real);
  return rel === "" || (!rel.startsWith("..") && !nodePath.isAbsolute(rel));
}

/** Every entry under `top`, `top` included: owned by this user or root, nothing writable by group or others, no link. */
function unprotectedTreeProblem(top: string, what: string, io: PathJudgeIo, tree: CatalogTreeReads): string | null {
  const uid = io.uid();
  if (uid === undefined) return null;
  const pending = [top];
  while (pending.length > 0) {
    const p = pending.pop()!;
    let st: ReturnType<PathJudgeIo["lstat"]>;
    try { st = io.lstat(p); } catch { return `${what} ${top}: ${p} cannot be inspected`; }
    if (st.isSymbolicLink()) return `${what} ${top} is not protected: ${p} is a link, which git would follow out of the folder judged`;
    if (st.uid !== uid && st.uid !== 0) return `${what} ${top} is not protected: ${p} is owned by uid ${st.uid}, not by you or root`;
    if ((st.mode & 0o022) !== 0) return `${what} ${top} is not protected: ${p} is writable by group or others`;
    if (st.isDirectory()) {
      let names: string[];
      try { names = tree.readEntries(p).map((entry) => entry.name); } catch { return `${what} ${top}: ${p} cannot be listed`; }
      for (const name of names) pending.push(nodePath.join(p, name));
    }
  }
  return null;
}

/** The object stores an object folder borrows: its info/alternates lines (absolute, or relative to the object folder). */
function alternatesOf(objects: string, tree: CatalogTreeReads): string[] {
  let text: string;
  try { text = tree.readText(nodePath.join(objects, "info", "alternates")); } catch { return []; }
  return text.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"))
    .map((l) => nodePath.resolve(objects, l.replace(/^"(.*)"$/, "$1")));
}

/**
 * Whether the catalog's git directory could be changed by another user (workspaces-g9q). The reader runs git in it: a commit written
 * there reads as clean, and a writable config can name a command (core.fsmonitor, core.hooksPath) that `git status` runs. Judged by
 * the owner and mode rule the root has (n31), over the git directory, its common directory (a linked worktree's objects and refs), every
 * object store borrowed through objects/info/alternates (followed transitively), and the folders above each. Each is judged only when it
 * resolves outside the OpenRig home (CoS ruling (A)); a worktree inside the home whose common directory lies outside is judged there, and
 * so is every store outside the home that a folder inside it borrows. Null when protected, or when git confirms the root is not in a
 * repository; the reason otherwise, including when git cannot resolve the repository at all.
 */
export function catalogGitProblemWith(
  catalogRoot: string, io: PathJudgeIo, git: CatalogRepositoryReads, tree: CatalogTreeReads, openrigHome?: string,
  dirs: CatalogGitDirs = catalogGitDirsWith(catalogRoot, git, tree),
): string | null {
  if (dirs.kind === "none") return null;
  if (dirs.kind === "unresolved") return `the managed skill catalog root ${catalogRoot} is in a git repository git could not resolve (${dirs.why}), so it cannot be judged`;
  // Each entry: a folder, what it is, its object folder (a git directory's objects/, or the borrowed store itself), and whether an
  // alternates file named it (a path written there is always judged as written; verify-sec, 2nd review).
  const queue: Array<[string, string, string, boolean]> = [
    [dirs.gitDir, "the managed skill catalog's git directory", nodePath.join(dirs.gitDir, "objects"), false],
    [dirs.commonDir, "the managed skill catalog's git common directory", nodePath.join(dirs.commonDir, "objects"), false],
  ];
  const judged = new Set<string>();
  while (queue.length > 0) {
    const [dir, what, objects, written] = queue.shift()!;
    let real: string;
    try { real = io.realpath(dir); } catch { return `${what} ${dir} cannot be resolved`; }
    const exempt = openrigHome !== undefined && insideRealHome(real, openrigHome, io);
    // verify-sec2 F1: every path as written is judged, before deduplicating by its real path: git keeps each spelling it was given.
    // An alternates entry is judged as written even when it resolves inside the home (verify-sec, 2nd review): a link in a writable
    // folder outside the home can be pointed elsewhere; the home exemption waives only the resolved target's own tree below.
    if (!exempt || written) {
      const chain = unprotectedChainProblem(dir, what, nodePath.resolve(dir), real, io);
      if (chain) return chain.why;
    }
    if (judged.has(real)) continue;
    judged.add(real);
    if (!exempt) {
      const inside = unprotectedTreeProblem(dir, what, io, tree);
      if (inside) return inside;
    }
    // verify-sec2 F3: the home exemption covers only folders inside the home; the stores an exempt folder borrows are each judged.
    for (const lent of alternatesOf(objects, tree)) queue.push([lent, "an object store the managed skill catalog's repository borrows (objects/info/alternates)", lent, true]);
  }
  return null;
}
