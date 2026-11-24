// workspaces-pocg.3 step 4b: the node implementation of the domain's WorkspaceRepository (domain/workspace-repository.ts): each question is the git command the domain used to run itself.
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { runSyncSite } from "../domain/sync-site-wrap.js";
import type { AncestryAnswer, RepositoryTopLevel, WorkTreeFile, WorkspaceRepository } from "../domain/workspace-repository.js";
import { REV_PARSE_GIT_DIRECTORIES, REV_PARSE_HEAD, REV_PARSE_SHOW_TOPLEVEL } from "./git-rev-parse.js";

const execFileAsync = promisify(execFile);
const REVIEW_BOUND_MS = 4000;
const VIEW_BOUND_MS = 5000;

/** `git -C dir <args>`, synchronous, optionally bounded (a bound ends it with SIGKILL), its standard error piped so a failure carries it. */
function git(dir: string, args: readonly string[], opts: { boundMs?: number; input?: string; allowAbsent?: boolean } = {}): string {
  try {
    return execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      ...(opts.boundMs !== undefined ? { timeout: opts.boundMs, killSignal: "SIGKILL" as const } : {}),
      maxBuffer: 2 * 1024 * 1024,
      input: opts.input,
      stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
  } catch (error) {
    if (opts.allowAbsent && (error as { status?: number }).status === 1) return "";
    throw error;
  }
}

function topLevel(dir: string, boundMs?: number): RepositoryTopLevel {
  try {
    return { kind: "root", path: git(dir, [...REV_PARSE_SHOW_TOPLEVEL], { boundMs }).trim() };
  } catch (error) {
    if ((error as { status?: number }).status === 128) return { kind: "not_a_repository" };
    return { kind: "failed", message: (error as Error).message };
  }
}

function metadataPaths(dir: string, boundMs?: number): { excludePath: string; commonDir: string } {
  const [excludePath, commonDir] = git(dir, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude", "--git-common-dir"], { boundMs }).trimEnd().split("\n");
  if (!excludePath || !commonDir) throw new Error("Git did not return exclusion and common metadata paths");
  return { excludePath, commonDir };
}

const ignoresCase = (dir: string, boundMs?: number): boolean =>
  git(dir, ["config", "--type=bool", "--get", "core.ignorecase"], { boundMs, allowAbsent: true }).trim() === "true";

function workTreeFiles(dir: string, relativePaths: readonly string[], ignoreCase: boolean, boundMs?: number): WorkTreeFile[] {
  const specs = [...new Set(relativePaths)].map((file) => `:(literal${ignoreCase ? ",icase" : ""})${file.split(path.sep).join("/")}`);
  return git(dir, ["ls-files", "--cached", "--others", "-t", "-z", "--", ...specs], { boundMs })
    .split("\0").filter(Boolean).map((record) => ({ tracked: record[0] !== "?", name: record.slice(2) }));
}

const ignoredAmong = (dir: string, files: readonly string[], boundMs?: number): Set<string> =>
  new Set(git(dir, ["check-ignore", "--stdin", "-z"], { boundMs, input: files.join("\0") + "\0", allowAbsent: true }).split("\0"));

const worktreePaths = (dir: string, boundMs?: number): string[] =>
  git(dir, ["worktree", "list", "--porcelain", "-z"], { boundMs }).split("\0\0")
    .map((record) => record.split("\0"))
    .filter((fields) => !fields.includes("bare"))
    .map((fields) => fields.find((field) => field.startsWith("worktree "))?.slice(9))
    .filter((peer): peer is string => !!peer);

async function gitDirectories(dir: string, boundMs: number): Promise<string[] | null> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync("git", ["-C", dir, ...REV_PARSE_GIT_DIRECTORIES], { timeout: boundMs, encoding: "utf8" }));
  } catch {
    return null;
  }
  return [...new Set(stdout.split("\n").filter(Boolean))].filter((candidate) => {
    try {
      return fs.statSync(candidate).isDirectory();
    } catch {
      return false;
    }
  });
}

/** The review's reads: `git <args>` in `dir`, bounded to four seconds, wrapped in the review's sync site; null when git cannot answer. */
function reviewGit(dir: string, args: string[]): string | null {
  try {
    return runSyncSite("review.gather.git", () => execFileSync("git", args, { cwd: dir, timeout: REVIEW_BOUND_MS, encoding: "utf8" })).trim();
  } catch {
    return null;
  }
}

function commitsBehindTip(dir: string, candidate: string): number | null {
  const base = reviewGit(dir, ["merge-base", candidate, "HEAD"]);
  if (!base) return null;
  const count = reviewGit(dir, ["rev-list", "--count", `${base}..HEAD`]);
  return count !== null && /^\d+$/.test(count) ? Number(count) : null;
}

async function viewGit(dir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: VIEW_BOUND_MS });
  return stdout.trim();
}

export function createNodeWorkspaceRepository(): WorkspaceRepository {
  return {
    topLevel,
    metadataPaths,
    ignoresCase,
    workTreeFiles,
    ignoredAmong,
    worktreePaths,
    gitDirectories,
    tipShort: (dir) => reviewGit(dir, ["rev-parse", "--short", "HEAD"]),
    findMergeCommit: (dir, sliceId) => {
      const found = reviewGit(dir, ["log", "--fixed-strings", `--grep=Merge ${sliceId}`, "--format=%h", "-1"]);
      return found && found.length > 0 ? found : null;
    },
    isOnTip: (dir, sha) => reviewGit(dir, ["merge-base", "--is-ancestor", sha, "HEAD"]) !== null,
    commitsBehindTip,
    resolveCommit: async (dir, token) => {
      try {
        return (await viewGit(dir, ["rev-parse", "--verify", `${token}^{commit}`])).toLowerCase();
      } catch {
        return null; // ambiguous, unknown, or malformed at the object store
      }
    },
    isRepository: async (dir) => {
      try {
        await viewGit(dir, ["rev-parse", "--git-dir"]);
        return true;
      } catch {
        return false;
      }
    },
    branchAndHead: async (dir) => ({
      branch: await viewGit(dir, ["rev-parse", "--abbrev-ref", "HEAD"]),
      head: await viewGit(dir, [...REV_PARSE_HEAD]),
    }),
    ancestry: async (dir, sha, ref): Promise<AncestryAnswer> => {
      try {
        await viewGit(dir, ["merge-base", "--is-ancestor", sha, ref]);
        return { kind: "ancestor" };
      } catch (err) {
        const { code, status } = err as { code?: string | number; status?: number };
        if (code === 1 || status === 1) return { kind: "not_ancestor" };
        return { kind: "failed", message: (err as Error).message ?? "" };
      }
    },
  };
}
