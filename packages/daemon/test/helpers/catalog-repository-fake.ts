// workspaces-vo33: an in-memory repository for the domain tests of the catalog reader and the git-ignore planner. It answers the
// CatalogRepositoryReads questions from a description, runs no git and touches no file, and records every question asked (so a row
// can say which one was put, and with what).
import type { CatalogRepositoryReads } from "../../src/domain/skill/skill-catalog-repository-reads.js";

export interface FakeRepository {
  /** What `repositoryRoot` answers for any folder; null: not in a repository. */
  root: string | null;
  /** Repository-relative changed paths, including both sides of a rename or copy. */
  changedPaths?: string[] | ((repoRoot: string, relativePath: string) => string[]);
  /** HEAD; absent: the repository has no commit, so the question throws. */
  head?: string;
  /** The committed texts, by repository-relative path (at whatever revision is asked: the fake has one commit). */
  committed?: Record<string, string>;
  /** Paths git's rules would ignore; and the repository-relative paths that are tracked. */
  ignored?: ReadonlySet<string>;
  tracked?: ReadonlySet<string>;
  /** A question that throws, as git does when it cannot answer: the method name. */
  broken?: ReadonlySet<keyof CatalogRepositoryReads>;
}

export function fakeRepositoryReads(repo: FakeRepository): Omit<CatalogRepositoryReads, "gitDirectories"> & { asked: string[] } {
  const asked: string[] = [];
  const fails = (method: keyof CatalogRepositoryReads): void => {
    if (repo.broken?.has(method)) throw new Error(`fatal: the fake repository cannot answer ${method}`);
  };
  return {
    asked,
    repositoryRoot: (dir) => { asked.push(`repositoryRoot ${dir}`); return repo.root; },
    changedPaths: (repoRoot, relativePath) => {
      asked.push(`changedPaths ${repoRoot} ${relativePath}`);
      fails("changedPaths");
      return typeof repo.changedPaths === "function" ? repo.changedPaths(repoRoot, relativePath) : repo.changedPaths ?? [];
    },
    headRevision: (repoRoot) => {
      asked.push(`headRevision ${repoRoot}`);
      fails("headRevision");
      if (repo.head === undefined) throw new Error("fatal: ambiguous argument 'HEAD': unknown revision");
      return repo.head;
    },
    committedText: (repoRoot, revision, path) => { asked.push(`committedText ${repoRoot} ${revision} ${path}`); return repo.committed?.[path] ?? null; },
    isIgnored: (repoRoot, path) => { asked.push(`isIgnored ${repoRoot} ${path}`); fails("isIgnored"); return repo.ignored?.has(path) ?? false; },
    isTracked: (repoRoot, relativePath) => { asked.push(`isTracked ${repoRoot} ${relativePath}`); fails("isTracked"); return repo.tracked?.has(relativePath) ?? false; },
  };
}

/** The whole git port over a fake repository: the repository's questions are answered from the description; "where is the git
 *  directory" is not one the reader or the planner asks, so it throws, and a row that reaches it says so. */
export function catalogReadsOver(repo: FakeRepository): CatalogRepositoryReads & { asked: string[] } {
  const reads = fakeRepositoryReads(repo);
  return { ...reads, gitDirectories: () => { throw new Error("the repository fake does not answer gitDirectories"); } };
}
