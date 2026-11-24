// workspaces-7c2: the node implementation of the catalog's git port, CatalogRepositoryReads (domain/skill-catalog-repository-reads.ts).
// It answers as git does and judges nothing; (workspaces-je62: every file-system answer moved to the tree adapter); the anti-corruption translation is here: execFileSync's thrown error
// becomes a "failed" answer carrying git's stderr and the error's message. The composition root (startup.ts) and the CLI (through
// skill-loadout-surface.ts) hand it to every caller of the judgement.
// workspaces-vo33: and the git questions the catalog's reader and its git-ignore planner ask (CatalogRepositoryReads): each is the
// git command the domain used to run itself, with the same arguments. Git's exit status 1 is the natural "no" of isIgnored and
// isTracked; every other failure throws.
import { execFileSync } from "node:child_process";
import type { CatalogRepositoryReads, GitDirectoryAnswer } from "../domain/skill-catalog-repository-reads.js";
import { REV_PARSE_GIT_DIRECTORIES, REV_PARSE_HEAD, REV_PARSE_SHOW_TOPLEVEL } from "./git-rev-parse.js";

function gitDirectories(catalogRoot: string): GitDirectoryAnswer {
  try {
    const stdout = execFileSync("git", ["-C", catalogRoot, ...REV_PARSE_GIT_DIRECTORIES],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LC_ALL: "C" } });
    return { kind: "answered", stdout };
  } catch (err) {
    const raw = (err as { stderr?: unknown }).stderr;
    return { kind: "failed", stderr: typeof raw === "string" ? raw : "", message: (err as Error).message };
  }
}

/** The exit status `check-ignore` and `ls-files --error-unmatch` use for "no": any other failure is not an answer. */
function noOrThrow(err: unknown): false {
  if ((err as { status?: number | null }).status === 1) return false;
  throw err;
}

export const NODE_CATALOG_GIT_READS: CatalogRepositoryReads = {
  repositoryRoot: (dir) => {
    try {
      return execFileSync("git", ["-C", dir, ...REV_PARSE_SHOW_TOPLEVEL], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return null;
    }
  },
  statusPorcelain: (repoRoot, relativePath) =>
    execFileSync("git", ["-C", repoRoot, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", relativePath], { encoding: "utf8" }),
  headRevision: (repoRoot) => execFileSync("git", ["-C", repoRoot, ...REV_PARSE_HEAD], { encoding: "utf8" }).trim(),
  committedText: (repoRoot, revision, path) => {
    try {
      return execFileSync("git", ["-C", repoRoot, "show", `${revision}:${path}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return null;
    }
  },
  isIgnored: (repoRoot, path) => {
    try {
      execFileSync("git", ["-C", repoRoot, "check-ignore", "-q", "--no-index", "--", path], { stdio: "ignore" });
      return true;
    } catch (err) {
      return noOrThrow(err);
    }
  },
  isTracked: (repoRoot, relativePath) => {
    try {
      execFileSync("git", ["-C", repoRoot, "ls-files", "--error-unmatch", "--", relativePath], { stdio: "ignore" });
      return true;
    } catch (err) {
      return noOrThrow(err);
    }
  },
  gitDirectories,
};
