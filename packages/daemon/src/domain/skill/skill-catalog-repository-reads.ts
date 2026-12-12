// workspaces-vo33: the questions the managed skill catalog's reader (the scan of the catalog) and its git-ignore planner (the
// projection) put to the git repository the catalog or a seat's folder lives in. The domain owns this port, in its own words; the
// node adapter (adapters/skill-catalog-git-reads.ts) answers each with the git command the domain used to run itself, and the
// domain keeps what the answers mean: which folders are dirty, which name a skill had at HEAD, what an ignore entry must cover.
// CatalogRepositoryReads (skill-catalog-git-judge.ts) extends it, so the one object every caller already passes carries these questions.
//
// Every question here is git's: it answers none from the file system (those are CatalogTreeReads). Each answers as git does, with no judgement. A question git cannot answer throws, except where the question has a natural "no":
// no repository (repositoryRoot: null), no such file at that revision (committedText: null), not ignored or not tracked (false).

/** What the git adapter learned when asked where the catalog's git directory is. A failure's reason is for display only: the domain
 *  judges the typed answer, never git's diagnostic words. An unrecognised failure stays failed, not not_repository. */
export type GitDirectoryAnswer =
  | { kind: "answered"; stdout: string }
  | { kind: "not_repository"; reason: string }
  | { kind: "failed"; reason: string };

export interface CatalogRepositoryReads {
  /** Ask git where the git directory of `catalogRoot` is. `rev-parse` runs no hook and no fsmonitor. */
  gitDirectories(catalogRoot: string): GitDirectoryAnswer;
  /** The top-level folder of the repository that holds `dir`, as git names it; null when git cannot say (not in a readable repository). */
  repositoryRoot(dir: string): string | null;
  /** The uncommitted and untracked paths under `relativePath` ("." for the whole repository) of the repository at `repoRoot`, in git's
   *  `status --porcelain=v1 -z --untracked-files=all` form: NUL-separated fields, a rename or copy followed by its original path.
   *  Throws when git cannot answer. */
  statusPorcelain(repoRoot: string, relativePath: string): string;
  /** The commit HEAD names in the repository at `repoRoot`. Throws when there is none (a repository with no commit). */
  headRevision(repoRoot: string): string;
  /** The text of `path` (relative to `repoRoot`) as committed at `revision`; null when that revision has no such file or git cannot read it. */
  committedText(repoRoot: string, revision: string, path: string): string | null;
  /** Whether git's ignore rules would ignore `path` (an absolute path), without regard to what is tracked. False when they would not;
   *  throws when git cannot answer. */
  isIgnored(repoRoot: string, path: string): boolean;
  /** Whether `relativePath` (relative to `repoRoot`) is tracked in the repository at `repoRoot`. False when it is not; throws when git
   *  cannot answer. */
  isTracked(repoRoot: string, relativePath: string): boolean;
}
