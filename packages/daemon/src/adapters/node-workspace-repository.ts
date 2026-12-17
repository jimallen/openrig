// workspaces-pocg.3 step 4b: the node implementation of the domain's WorkspaceRepository (domain/workspace-repository.ts): each question is the git command the domain used to run itself.
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { runSyncSite } from "../domain/sync-site-wrap.js";
import { SyncChildTimeoutError } from "../domain/sync-child-timeout-error.js";
import type { AncestryAnswer, RepositoryTopLevel, WorkTreeFile, WorkspaceRepository } from "../domain/workspace-repository.js";
import { REV_PARSE_GIT_DIRECTORIES, REV_PARSE_HEAD, REV_PARSE_SHOW_TOPLEVEL } from "./git-rev-parse.js";
import { throwIfChildTimedOut } from "./sync-child-bound.js";

const execFileAsync = promisify(execFile);
/** Default upper bound for synchronous git reads when callers omit `boundMs` (workspaces-6rya). */
export const DEFAULT_SYNC_GIT_BOUND_MS = 5_000;
const REVIEW_BOUND_MS = 4000;
const VIEW_BOUND_MS = 5000;

/** `git -C dir <args>`, synchronous and ALWAYS bounded (ends with SIGKILL on timeout and throws SyncChildTimeoutError). */
function git(
  dir: string,
  args: readonly string[],
  opts: { boundMs?: number | undefined; defaultBoundMs?: number | undefined; input?: string; allowAbsent?: boolean } = {},
): string {
  const boundMs = Math.max(1, Math.trunc(opts.boundMs ?? opts.defaultBoundMs ?? DEFAULT_SYNC_GIT_BOUND_MS));
  try {
    return execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      timeout: boundMs,
      killSignal: "SIGKILL",
      maxBuffer: 2 * 1024 * 1024,
      input: opts.input,
      stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
  } catch (error) {
    throwIfChildTimedOut(error, `git ${args[0] ?? ""}`.trim(), boundMs);
    if (opts.allowAbsent && (error as { status?: number }).status === 1) return "";
    throw error;
  }
}

function topLevel(dir: string, boundMs?: number, defaultBoundMs?: number): RepositoryTopLevel {
  try {
    return { kind: "root", path: git(dir, [...REV_PARSE_SHOW_TOPLEVEL], { boundMs, defaultBoundMs }).trim() };
  } catch (error) {
    if (error instanceof SyncChildTimeoutError) throw error;
    if ((error as { status?: number }).status === 128) return { kind: "not_a_repository" };
    return { kind: "failed", message: (error as Error).message };
  }
}

function metadataPaths(dir: string, boundMs?: number, defaultBoundMs?: number): { excludePath: string; commonDir: string } {
  const [excludePath, commonDir] = git(dir, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude", "--git-common-dir"], { boundMs, defaultBoundMs }).trimEnd().split("\n");
  if (!excludePath || !commonDir) throw new Error("Git did not return exclusion and common metadata paths");
  return { excludePath, commonDir };
}

const ignoresCase = (dir: string, boundMs?: number, defaultBoundMs?: number): boolean =>
  git(dir, ["config", "--type=bool", "--get", "core.ignorecase"], { boundMs, defaultBoundMs, allowAbsent: true }).trim() === "true";

function workTreeFiles(dir: string, relativePaths: readonly string[], ignoreCase: boolean, boundMs?: number, defaultBoundMs?: number): WorkTreeFile[] {
  const specs = [...new Set(relativePaths)].map((file) => `:(literal${ignoreCase ? ",icase" : ""})${file.split(path.sep).join("/")}`);
  return git(dir, ["ls-files", "--cached", "--others", "-t", "-z", "--", ...specs], { boundMs, defaultBoundMs })
    .split("\0").filter(Boolean).map((record) => ({ tracked: !record.startsWith("?"), name: record.slice(2) }));
}

const ignoredAmong = (dir: string, files: readonly string[], boundMs?: number, defaultBoundMs?: number): Set<string> =>
  new Set(git(dir, ["check-ignore", "--stdin", "-z"], { boundMs, defaultBoundMs, input: files.join("\0") + "\0", allowAbsent: true }).split("\0"));

const worktreePaths = (dir: string, boundMs?: number, defaultBoundMs?: number): string[] =>
  git(dir, ["worktree", "list", "--porcelain", "-z"], { boundMs, defaultBoundMs }).split("\0\0")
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

/** The review's reads: `git <args>` in `dir`, bounded, wrapped in the review's sync site; null when git cannot answer; throws SyncChildTimeoutError on timeout. */
function reviewGit(dir: string, args: string[], reviewBoundMs: number = REVIEW_BOUND_MS): string | null {
  const boundMs = Math.max(1, Math.trunc(reviewBoundMs));
  try {
    return runSyncSite("review.gather.git", () =>
      execFileSync("git", args, { cwd: dir, timeout: boundMs, killSignal: "SIGKILL", encoding: "utf8" }),
    ).trim();
  } catch (error) {
    throwIfChildTimedOut(error, `git ${args[0] ?? ""}`.trim(), boundMs);
    return null;
  }
}

function commitsBehindTip(dir: string, candidate: string, reviewBoundMs: number = REVIEW_BOUND_MS): number | null {
  const base = reviewGit(dir, ["merge-base", candidate, "HEAD"], reviewBoundMs);
  if (!base) return null;
  const count = reviewGit(dir, ["rev-list", "--count", `${base}..HEAD`], reviewBoundMs);
  return count !== null && /^\d+$/.test(count) ? Number(count) : null;
}

async function viewGit(dir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: VIEW_BOUND_MS });
  return stdout.trim();
}

export function createNodeWorkspaceRepository(options?: {
  defaultSyncBoundMs?: number;
  reviewBoundMs?: number;
}): WorkspaceRepository {
  const defaultSyncBoundMs = options?.defaultSyncBoundMs ?? DEFAULT_SYNC_GIT_BOUND_MS;
  const reviewBoundMs = options?.reviewBoundMs ?? REVIEW_BOUND_MS;
  return {
    topLevel: (dir, boundMs) => topLevel(dir, boundMs, defaultSyncBoundMs),
    metadataPaths: (dir, boundMs) => metadataPaths(dir, boundMs, defaultSyncBoundMs),
    ignoresCase: (dir, boundMs) => ignoresCase(dir, boundMs, defaultSyncBoundMs),
    workTreeFiles: (dir, relativePaths, ignoreCase, boundMs) => workTreeFiles(dir, relativePaths, ignoreCase, boundMs, defaultSyncBoundMs),
    ignoredAmong: (dir, files, boundMs) => ignoredAmong(dir, files, boundMs, defaultSyncBoundMs),
    worktreePaths: (dir, boundMs) => worktreePaths(dir, boundMs, defaultSyncBoundMs),
    gitDirectories,
    tipShort: (dir) => reviewGit(dir, ["rev-parse", "--short", "HEAD"], reviewBoundMs),
    findMergeCommit: (dir, sliceId) => {
      const found = reviewGit(dir, ["log", "--fixed-strings", `--grep=Merge ${sliceId}`, "--format=%h", "-1"], reviewBoundMs);
      return found && found.length > 0 ? found : null;
    },
    isOnTip: (dir, sha) => reviewGit(dir, ["merge-base", "--is-ancestor", sha, "HEAD"], reviewBoundMs) !== null,
    commitsBehindTip: (dir, candidate) => commitsBehindTip(dir, candidate, reviewBoundMs),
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
        return { kind: "failed", message: err instanceof Error ? err.message : (typeof err === "object" && err !== null && typeof (err as { message?: unknown }).message === "string" ? (err as { message: string }).message : "") };
      }
    },
  };
}
