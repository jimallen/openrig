// workspaces-7c2: the node implementation of the catalog git judgement's CatalogGitReads port (domain/skill-catalog-git-judge.ts).
// It answers as git and the file system do and judges nothing; the anti-corruption translation is here: execFileSync's thrown error
// becomes a "failed" answer carrying git's stderr and the error's message. The composition root (startup.ts) and the CLI (through
// skill-loadout-surface.ts) hand it to every caller of the judgement.
// workspaces-vo33: and the git questions the catalog's reader and its git-ignore planner ask (CatalogRepositoryReads): each is the
// git command the domain used to run itself, with the same arguments. Git's exit status 1 is the natural "no" of isIgnored and
// isTracked; every other failure throws.
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import type { CatalogGitReads, GitDirectoryAnswer } from "../domain/skill-catalog-git-judge.js";

function gitDirectories(catalogRoot: string): GitDirectoryAnswer {
  try {
    const stdout = execFileSync("git", ["-C", catalogRoot, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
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

export const NODE_CATALOG_GIT_READS: CatalogGitReads = {
  repositoryRoot: (dir) => {
    try {
      return execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return null;
    }
  },
  statusPorcelain: (repoRoot, relativePath) =>
    execFileSync("git", ["-C", repoRoot, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", relativePath], { encoding: "utf8" }),
  headRevision: (repoRoot) => execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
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
  realpath: (p) => realpathSync(p),
  hasEntry: (p) => { try { lstatSync(p); return true; } catch { return false; } },
  listFolder: (p) => readdirSync(p),
  readText: (p) => readFileSync(p, "utf8"),
};
