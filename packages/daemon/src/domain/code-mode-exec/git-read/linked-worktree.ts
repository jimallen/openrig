// workspaces-wm5tu: a linked worktree of the repository being read. It keeps its own HEAD and index in its registration,
// <repository>/.git/worktrees/<name>, and shares everything else. These rules decide which registration a .git file may name and
// which directory holds each file. They never let a pointer choose a directory outside the repository's own metadata.
import path from "node:path";
import { GitReadError } from "./git-objects.js";
import { hasEdgeWhiteSpaceComponent, isGitRelPath, type FileTime, type GitRelPath, type RepositoryFiles } from "./repository-files.js";

const GITDIR_PREFIX = "gitdir: ";

function pointerText(bytes: Buffer): string {
  return bytes.toString("utf8").replace(/[\r\n]+$/, "");
}

/** The registration (`worktrees/<name>`, relative to the repository's metadata directory) a .git file names; else a refusal. */
export function worktreeRegistration(repositoryRoot: string, worktreeRoot: string, gitFile: Buffer): GitRelPath {
  const text = pointerText(gitFile);
  const registrations = path.join(repositoryRoot, ".git", "worktrees");
  const target = text.startsWith(GITDIR_PREFIX) ? path.resolve(worktreeRoot, text.slice(GITDIR_PREFIX.length)) : "";
  const name = path.basename(target);
  if (path.dirname(target) !== registrations || !isGitRelPath(name) || hasEdgeWhiteSpaceComponent(name)) {
    throw new GitReadError("git_repo_denied", "the linked worktree's .git file does not name a worktree registered in the seat's repository");
  }
  return `worktrees/${name}`;
}

/** Refuse a registration that is not this worktree's, or that shares any metadata directory but the repository's own. */
export function assertRegisteredWorktree(
  repositoryRoot: string,
  worktreeRoot: string,
  registration: GitRelPath,
  pointers: { readonly gitdir: Buffer | null; readonly commondir: Buffer | null },
): void {
  const gitDir = path.join(repositoryRoot, ".git");
  const from = path.join(gitDir, registration);
  const names = (pointer: Buffer | null, expected: string): boolean => pointer !== null && path.resolve(from, pointerText(pointer)) === expected;
  if (!names(pointers.commondir, gitDir) || !names(pointers.gitdir, path.join(worktreeRoot, ".git"))) {
    throw new GitReadError("git_repo_denied", "the worktree registration does not belong to this worktree and repository");
  }
}

/** What the reader asks for that every worktree of a repository shares (gitrepository-layout). The rest is the worktree's own. */
const SHARED_TOP_LEVEL: ReadonlySet<string> = new Set(["config", "info", "objects", "packed-refs", "refs", "reftable", "shallow"]);
const OWN_REFS = /^refs\/(?:bisect|rewritten|worktree)(?:\/|$)/;

function isShared(rel: GitRelPath): boolean {
  // The registration's commondir is already resolved and proved; the question left is whether the shared directory borrows from another.
  if (rel === "commondir") return true;
  return SHARED_TOP_LEVEL.has(rel.split("/")[0] ?? "") && !OWN_REFS.test(rel);
}

/** One worktree's repository files: its registration for its HEAD, index and own refs, the shared directory for the rest. */
export class LinkedWorktreeFiles implements RepositoryFiles {
  private readonly shared: RepositoryFiles;
  private readonly own: RepositoryFiles;

  constructor(shared: RepositoryFiles, own: RepositoryFiles) {
    this.shared = shared;
    this.own = own;
  }

  private holding(rel: GitRelPath): RepositoryFiles {
    return isShared(rel) ? this.shared : this.own;
  }

  readGitFile(rel: GitRelPath, maxBytes: number): Buffer | null {
    return this.holding(rel).readGitFile(rel, maxBytes);
  }

  readGitRange(rel: GitRelPath, offset: number, length: number): Buffer | null {
    return this.holding(rel).readGitRange(rel, offset, length);
  }

  gitFileSize(rel: GitRelPath): number | null {
    return this.holding(rel).gitFileSize(rel);
  }

  gitFileMtime(rel: GitRelPath): FileTime | null {
    return this.holding(rel).gitFileMtime(rel);
  }

  listGitDir(rel: GitRelPath, maxEntries: number): readonly string[] | null {
    return this.holding(rel).listGitDir(rel, maxEntries);
  }
}
