// workspaces-vo33: an in-memory repository for the domain tests of the catalog reader and the git-ignore planner. It answers the
// CatalogRepositoryReads questions from a description, runs no git and touches no file, and records every question asked (so a row
// can say which one was put, and with what).
import type { CatalogGitReads } from "../../src/domain/skill-catalog-git-judge.js";
import type { CatalogRepositoryReads } from "../../src/domain/skill-catalog-repository-reads.js";

export interface FakeRepository {
  /** What `repositoryRoot` answers for any folder; null: not in a repository. */
  root: string | null;
  /** The raw `status --porcelain=v1 -z` text; or a function of what was asked. */
  status?: string | ((repoRoot: string, relativePath: string) => string);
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

export function fakeRepositoryReads(repo: FakeRepository): CatalogRepositoryReads & { asked: string[] } {
  const asked: string[] = [];
  const fails = (method: keyof CatalogRepositoryReads): void => {
    if (repo.broken?.has(method)) throw new Error(`fatal: the fake repository cannot answer ${method}`);
  };
  return {
    asked,
    repositoryRoot: (dir) => { asked.push(`repositoryRoot ${dir}`); return repo.root; },
    statusPorcelain: (repoRoot, relativePath) => {
      asked.push(`statusPorcelain ${repoRoot} ${relativePath}`);
      fails("statusPorcelain");
      return typeof repo.status === "function" ? repo.status(repoRoot, relativePath) : repo.status ?? "";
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

/** The whole CatalogGitReads over a fake repository, for code that takes the one port: the repository's questions are answered from
 *  the description, `realpath` is the identity (the fake's paths are already canonical), and the judgement's own reads (git
 *  directories, entries, listings, text) throw, so a row that reaches them says so instead of passing on invented answers. */
export function catalogReadsOver(repo: FakeRepository): CatalogGitReads & { asked: string[] } {
  const reads = fakeRepositoryReads(repo);
  const notAsked = (what: string) => (): never => { throw new Error(`the repository fake does not answer ${what}`); };
  return {
    ...reads,
    gitDirectories: notAsked("gitDirectories"),
    realpath: (p) => p,
    hasEntry: notAsked("hasEntry"),
    listFolder: notAsked("listFolder"),
    readText: notAsked("readText"),
  };
}
