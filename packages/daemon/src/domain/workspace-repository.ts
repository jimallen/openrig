// workspaces-pocg.3 step 4b, hexagonal burn-down: the questions the domain puts to the git repository a workspace lives in, in its own words: where the work tree's top is, where the
// repository keeps its exclude file and common metadata, which of some files are tracked or ignored, which worktrees share the repository, what the main tip is, whether a commit is on
// it. The node adapter (src/adapters/node-workspace-repository.ts) answers each with the git command the domain used to run itself; the domain keeps what the answers mean.
// It is a sibling of CatalogRepositoryReads (skill-catalog-repository-reads.ts), which asks git about the managed skill catalog; this one asks about workspaces, the review
// and the execution view. A question git cannot answer throws, except where the method says it answers null or false.
//
// INSTALLED once at startup, like the process table (process-table.ts): the readers that need it (generated-file hygiene, the project rig's exclude entry, the workflow
// guidance and the Codex git-dir resolver) are free functions with several callers. With none installed every question throws WorkspaceRepositoryUnavailableError, which each
// reader already treats as "git could not answer": it never reads as "not a repository". The review gather and the execution view take it as a dependency.

export class WorkspaceRepositoryUnavailableError extends Error {
  readonly code = "WORKSPACE_REPOSITORY_UNAVAILABLE";
  constructor() {
    super("no workspace repository is installed");
    this.name = "WorkspaceRepositoryUnavailableError";
  }
}

/** What git said when asked where a work tree's top is. `not_a_repository` is git's own "fatal: not a git repository" (exit 128); any other failure is `failed`. */
export type RepositoryTopLevel =
  | { kind: "root"; path: string }
  | { kind: "not_a_repository" }
  | { kind: "failed"; message: string };

/** A file git lists in a work tree: whether it is tracked (otherwise it is only present), and its path relative to the listed directory, with `/` separators. */
export interface WorkTreeFile { tracked: boolean; name: string }

/** How an `is-ancestor` question ended: yes, no (exit 1), or git could not answer. */
export type AncestryAnswer = { kind: "ancestor" } | { kind: "not_ancestor" } | { kind: "failed"; message: string };

export interface WorkspaceRepository {
  /** The top-level folder of the work tree that holds `dir`. */
  topLevel(dir: string, boundMs?: number): RepositoryTopLevel;
  /** Absolute paths of the repository's `info/exclude` for the work tree at `dir`, and of its common git directory. Throws when git cannot say. */
  metadataPaths(dir: string, boundMs?: number): { excludePath: string; commonDir: string };
  /** Whether git folds case in file names here (`core.ignorecase`); false when it is unset. */
  ignoresCase(dir: string, boundMs?: number): boolean;
  /** The tracked and untracked files at `relativePaths` (literal paths, never patterns) under `dir`, compared with or without case folding. Throws when git cannot answer. */
  workTreeFiles(dir: string, relativePaths: readonly string[], ignoreCase: boolean, boundMs?: number): WorkTreeFile[];
  /** Those of `files` (absolute paths) git's ignore rules ignore, in the form git printed them. Throws when git cannot answer. */
  ignoredAmong(dir: string, files: readonly string[], boundMs?: number): Set<string>;
  /** The work trees that share the repository at `dir`, bare ones left out. Throws when git cannot answer. */
  worktreePaths(dir: string, boundMs?: number): string[];
  /** The absolute git directory and common git directory for `dir` that exist as directories; null when git cannot say. Asynchronous: the daemon keeps serving while git runs. */
  gitDirectories(dir: string, boundMs: number): Promise<string[] | null>;
  /** The review's facts about the main line of the repository at `dir`; each null when git cannot answer. Bounded to four seconds each. */
  tipShort(dir: string): string | null;
  findMergeCommit(dir: string, sliceId: string): string | null;
  /** Whether `sha` is on the tip: true when it is, false when it is not or git cannot say. */
  isOnTip(dir: string, sha: string): boolean;
  commitsBehindTip(dir: string, candidate: string): number | null;
  /** The execution view's reads, asynchronous and bounded to five seconds each. `resolveCommit` answers null when the token is ambiguous, unknown or malformed. */
  resolveCommit(dir: string, token: string): Promise<string | null>;
  isRepository(dir: string): Promise<boolean>;
  /** The branch and the HEAD commit of the work tree at `dir`. Rejects when git cannot answer. */
  branchAndHead(dir: string): Promise<{ branch: string; head: string }>;
  ancestry(dir: string, sha: string, ref: string): Promise<AncestryAnswer>;
}

let installed: WorkspaceRepository | null = null;

/** Installed once at startup (null removes it). */
export function installWorkspaceRepository(repository: WorkspaceRepository | null): void {
  installed = repository;
}

/** The installed repository, or one that says it has none. */
export function installedWorkspaceRepository(): WorkspaceRepository {
  return installed ?? NO_WORKSPACE_REPOSITORY;
}

const unavailable = (): never => { throw new WorkspaceRepositoryUnavailableError(); };
const NO_WORKSPACE_REPOSITORY: WorkspaceRepository = {
  topLevel: () => ({ kind: "failed", message: new WorkspaceRepositoryUnavailableError().message }),
  metadataPaths: unavailable,
  ignoresCase: unavailable,
  workTreeFiles: unavailable,
  ignoredAmong: unavailable,
  worktreePaths: unavailable,
  gitDirectories: () => Promise.reject(new WorkspaceRepositoryUnavailableError()),
  tipShort: () => null,
  findMergeCommit: () => null,
  isOnTip: () => false,
  commitsBehindTip: () => null,
  resolveCommit: () => Promise.resolve(null),
  isRepository: () => Promise.resolve(false),
  branchAndHead: () => Promise.reject(new WorkspaceRepositoryUnavailableError()),
  ancestry: () => Promise.resolve({ kind: "failed", message: new WorkspaceRepositoryUnavailableError().message }),
};
