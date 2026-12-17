// workspaces-7c2: the node implementation of the catalog's git port, CatalogRepositoryReads (domain/skill/skill-catalog-repository-reads.ts).
// It answers as git does and judges nothing; (workspaces-je62: every file-system answer moved to the tree adapter); the anti-corruption translation is here: execFileSync's thrown error
// becomes a typed no-repository answer only for git's recognized C-locale failure, and a failed answer otherwise. The composition root (startup.ts) and the CLI (through
// skill-loadout-surface.ts) hand it to every caller of the judgement.
// workspaces-vo33: and the git questions the catalog's reader and its git-ignore planner ask (CatalogRepositoryReads): each is the
// git command the domain used to run itself, with the same arguments. Git's exit status 1 is the natural "no" of isIgnored and
// isTracked; every other failure throws.
import { execFileSync } from "node:child_process";
import type { CatalogRepositoryReads, GitDirectoryAnswer } from "../domain/skill/skill-catalog-repository-reads.js";
import { REV_PARSE_GIT_DIRECTORIES, REV_PARSE_HEAD, REV_PARSE_SHOW_TOPLEVEL } from "./git-rev-parse.js";
import { throwIfChildTimedOut } from "./sync-child-bound.js";

/** Default upper bound for synchronous git reads in the skill catalog adapter (workspaces-6rya). */
export const CATALOG_GIT_TIMEOUT_MS = 5_000;

/** The exit status `check-ignore` and `ls-files --error-unmatch` use for "no": any other failure is not an answer. */
function noOrThrow(err: unknown): false {
  if ((err as { status?: number | null }).status === 1) return false;
  throw err;
}

/** The answer git's `rev-parse --git-dir --git-common-dir` output gives (workspaces-9a80x: read here, at the edge, so the domain never
 *  sees git's wire format): its first two lines, the git directory and the common directory; output naming fewer is a failed answer,
 *  which the domain judges unresolved, never a repository and never "no repository". */
export function gitDirectoriesFromRevParse(stdout: string): GitDirectoryAnswer {
  const [gitDir, commonDir] = stdout.trim().split("\n");
  return gitDir && commonDir ? { kind: "answered", gitDir, commonDir } : { kind: "failed", reason: "git named no git directory" };
}

/** Translate git's bounded C-locale failure at the adapter edge. Status 128 alone is ambiguous (bad config also uses it), so only the
 *  observed no-repository diagnostic qualifies; a changed wording or status remains an unrecognised failure for the domain to refuse. */
export function gitDirectoryFailure(err: unknown): GitDirectoryAnswer {
  const failure = err as { status?: unknown; stderr?: unknown; message?: unknown };
  const stderr = typeof failure.stderr === "string" ? failure.stderr.trim() : "";
  const firstLine = stderr.split("\n")[0];
  const reason = firstLine !== undefined && firstLine.length > 0 ? firstLine : (typeof failure.message === "string" ? failure.message : "git failed without a diagnostic");
  return failure.status === 128 && /^fatal: not a git repository\b/.test(stderr)
    ? { kind: "not_repository", reason }
    : { kind: "failed", reason };
}

/** Git's -z status has one path per entry, then an original path after a rename or copy. */
export function changedPathsFromPorcelain(status: string): string[] {
  const paths: string[] = [];
  const fields = status.split("\0");
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field === undefined || field.length < 4) continue;
    paths.push(field.slice(3));
    if (/[RC]/.test(field.slice(0, 2))) paths.push(fields[++i] ?? "");
  }
  return paths;
}

export function createNodeCatalogGitReads(timeoutMs: number = CATALOG_GIT_TIMEOUT_MS): CatalogRepositoryReads {
  const boundMs = Math.max(1, Math.trunc(timeoutMs));
  return {
    gitDirectories: (catalogRoot: string): GitDirectoryAnswer => {
      try {
        const stdout = execFileSync("git", ["-C", catalogRoot, ...REV_PARSE_GIT_DIRECTORIES], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, LC_ALL: "C" },
          timeout: boundMs,
          killSignal: "SIGKILL",
        });
        return gitDirectoriesFromRevParse(stdout);
      } catch (err) {
        throwIfChildTimedOut(err, "git rev-parse", boundMs);
        return gitDirectoryFailure(err);
      }
    },
    repositoryRoot: (dir) => {
      try {
        return execFileSync("git", ["-C", dir, ...REV_PARSE_SHOW_TOPLEVEL], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: boundMs,
          killSignal: "SIGKILL",
        }).trim();
      } catch (err) {
        throwIfChildTimedOut(err, "git rev-parse", boundMs);
        return null;
      }
    },
    changedPaths: (repoRoot, relativePath) => {
      try {
        const status = execFileSync("git", ["-C", repoRoot, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", relativePath], {
          encoding: "utf8",
          timeout: boundMs,
          killSignal: "SIGKILL",
        });
        return changedPathsFromPorcelain(status);
      } catch (err) {
        throwIfChildTimedOut(err, "git status", boundMs);
        throw err;
      }
    },
    headRevision: (repoRoot) => {
      try {
        return execFileSync("git", ["-C", repoRoot, ...REV_PARSE_HEAD], {
          encoding: "utf8",
          timeout: boundMs,
          killSignal: "SIGKILL",
        }).trim();
      } catch (err) {
        throwIfChildTimedOut(err, "git rev-parse", boundMs);
        throw err;
      }
    },
    committedText: (repoRoot, revision, path) => {
      try {
        return execFileSync("git", ["-C", repoRoot, "show", `${revision}:${path}`], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: boundMs,
          killSignal: "SIGKILL",
        });
      } catch (err) {
        throwIfChildTimedOut(err, "git show", boundMs);
        return null;
      }
    },
    isIgnored: (repoRoot, path) => {
      try {
        execFileSync("git", ["-C", repoRoot, "check-ignore", "-q", "--no-index", "--", path], {
          stdio: "ignore",
          timeout: boundMs,
          killSignal: "SIGKILL",
        });
        return true;
      } catch (err) {
        throwIfChildTimedOut(err, "git check-ignore", boundMs);
        return noOrThrow(err);
      }
    },
    isTracked: (repoRoot, relativePath) => {
      try {
        execFileSync("git", ["-C", repoRoot, "ls-files", "--error-unmatch", "--", relativePath], {
          stdio: "ignore",
          timeout: boundMs,
          killSignal: "SIGKILL",
        });
        return true;
      } catch (err) {
        throwIfChildTimedOut(err, "git ls-files", boundMs);
        return noOrThrow(err);
      }
    },
  };
}

export const NODE_CATALOG_GIT_READS: CatalogRepositoryReads = createNodeCatalogGitReads();
