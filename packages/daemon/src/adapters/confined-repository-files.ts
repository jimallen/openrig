// workspaces-q0ygw.9a: the adapter behind the RepositoryFiles port. Every file is opened through Phase 1's C4 opener
// (openWorkspaceFileC4: O_NOFOLLOW|O_NONBLOCK, regular files only, the open descriptor proved inside the workspace root), and every
// byte is read from that descriptor. The repository must be the workspace's own `.git` directory: a `.git` file (gitdir:
// indirection), a symlinked `.git`, or a missing one is refused, and the reader never walks up to a parent repository.
// workspaces-wm5tu: `openWorktree` is the one reader of a `.git` file. It accepts only a registration in the repository's own
// metadata directory that names the same worktree back, and it opens every file under the repository root.
import fs from "node:fs";
import path from "node:path";
import { GitReadError } from "../domain/code-mode-exec/git-read/git-objects.js";
import { LinkedWorktreeFiles, assertRegisteredWorktree, worktreeRegistration } from "../domain/code-mode-exec/git-read/linked-worktree.js";
import { Repository } from "../domain/code-mode-exec/git-read/repository.js";
import { hasEdgeWhiteSpaceComponent, isDeniedRepositoryPath, isGitRelPath, type FileTime, type GitRelPath, type RepositoryFiles } from "../domain/code-mode-exec/git-read/repository-files.js";
import { runGitRead, type GitReadResult } from "../domain/code-mode-exec/git-read/verbs.js";
import { openWorkspaceFileC4, walkSafePathUnderRoot } from "./code-mode-executor.js";
import { ConfinedWorkTreeFiles } from "./confined-work-tree-files.js";
import {
  darwinListHeldDir,
  darwinLstatHeldEntry,
  heldDirectoryUnsupportedReason,
  readsHeldDirectories,
  withHeldDirectory,
} from "./held-directory.js";
import type { DarwinHeldDirAddon } from "./darwin-held-dir.js";
import { nodeMonotonicClock } from "./node-monotonic-clock.js";
import { nodeZlibInflater } from "./node-zlib-inflater.js";
import type { MonotonicClock } from "../domain/monotonic-clock.js";

export interface ConfinedRepositoryFilesOptions {
  readonly platform?: NodeJS.Platform | undefined;
  readonly readlinkSync?: ((p: string) => string) | undefined;
  readonly darwinAddon?: DarwinHeldDirAddon | null | undefined;
  readonly onHeldHook?: (() => void) | undefined;
}

/** Translate the C4 opener's refusals into the reader's error codes (anti-corruption at the edge). */
function translate(error: unknown, rel: string): never {
  if (error instanceof GitReadError) throw error;
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith("budget_exceeded")) {
    throw new GitReadError("git_budget_exceeded", `repository directory ${rel} exceeded entry budget`);
  }
  if (message.startsWith("held_directory_unsupported")) {
    throw new GitReadError("git_repo_unsupported", `repository path ${rel} cannot be read here: ${message.slice(message.indexOf(":") + 2)}`);
  }
  if (code === "ELOOP" || /^(directory_moved|symlink_denied|symlink_race_detected|fd_verification_failed|fd_deleted_mismatch|secret_path_denied|not_regular_file|invalid_path|outside_workspace)/.test(message)) {
    throw new GitReadError("git_repo_denied", `repository file ${rel} was refused: ${message.split(":")[0] ?? "denied"}`);
  }
  throw new GitReadError("git_read_failed", `repository file ${rel} could not be read (${code || "error"})`);
}

function isMissing(error: unknown): boolean {
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
  return code === "ENOENT" || code === "ENOTDIR";
}

/** A worktree's .git file and its registration's pointers each hold one path. */
const MAX_POINTER_BYTES = 8_192;

function readExactly(fd: number, offset: number, length: number, rel: string): Buffer {
  const buf = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const n = fs.readSync(fd, buf, done, length - done, offset + done);
    if (n <= 0) throw new GitReadError("git_read_failed", `repository file ${rel} changed size during the read`);
    done += n;
  }
  return buf;
}

/** The .git file of a linked worktree under `repositoryRootReal`, opened through the C4 opener with that one path allowed. */
function readWorktreeGitFile(repositoryRootReal: string, worktreeRoot: string, opts: ConfinedRepositoryFilesOptions): Buffer {
  const rel = path.join(path.relative(repositoryRootReal, worktreeRoot), ".git");
  try {
    const { fd, size } = openWorkspaceFileC4(repositoryRootReal, rel, { ...opts, isDenied: (candidate) => candidate !== rel });
    try {
      if (size > MAX_POINTER_BYTES) throw new GitReadError("git_repo_denied", "the linked worktree's .git file is too large");
      return readExactly(fd, 0, size, ".git");
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (isMissing(error)) throw new GitReadError("git_repo_denied", "the directory is not a linked worktree: it has no .git file");
    return translate(error, ".git");
  }
}

export class ConfinedRepositoryFiles implements RepositoryFiles {
  private readonly root: string;
  /** The directory every repository path is relative to: `.git`, or a worktree's registration inside it. */
  private readonly gitDir: string;
  private readonly opts: ConfinedRepositoryFilesOptions;

  private constructor(workspaceRootReal: string, opts: ConfinedRepositoryFilesOptions, gitDir = ".git") {
    this.root = workspaceRootReal;
    this.gitDir = gitDir;
    this.opts = opts;
  }

  /** The files of a linked worktree of `repositoryRootReal`, or a refusal when its pointers name anything else. */
  static openWorktree(repositoryRootReal: string, worktreeRoot: string, opts: ConfinedRepositoryFilesOptions = {}): RepositoryFiles {
    const shared = ConfinedRepositoryFiles.open(repositoryRootReal, opts);
    const registration = worktreeRegistration(repositoryRootReal, worktreeRoot, readWorktreeGitFile(repositoryRootReal, worktreeRoot, opts));
    const own = new ConfinedRepositoryFiles(repositoryRootReal, opts, `.git/${registration}`);
    assertRegisteredWorktree(repositoryRootReal, worktreeRoot, registration, {
      gitdir: own.readGitFile("gitdir", MAX_POINTER_BYTES),
      commondir: own.readGitFile("commondir", MAX_POINTER_BYTES),
    });
    return new LinkedWorktreeFiles(shared, own);
  }

  /** The workspace's own repository, or a refusal naming why it cannot be read. */
  static open(workspaceRootReal: string, opts: ConfinedRepositoryFilesOptions = {}): ConfinedRepositoryFiles {
    // Refuse every verb up front on platforms without a verified held-directory route (Linux /proc/self/fd
    // or macOS verified N-API held-directory module), so no verb answers from partial reads.
    const platform = opts.platform ?? process.platform;
    if (!readsHeldDirectories(platform, opts)) {
      throw new GitReadError("git_repo_unsupported", `git reads are unavailable on ${platform}: ${heldDirectoryUnsupportedReason(platform)}`);
    }
    if (platform === "darwin") {
      let gitStat: ReturnType<typeof darwinLstatHeldEntry>;
      try {
        // Proves root descriptor (rel = "") via F_GETPATH and stats .git through the held root fd.
        gitStat = darwinLstatHeldEntry(workspaceRootReal, "", ".git", opts);
      } catch (error) {
        return translate(error, ".git");
      }
      if (!gitStat) {
        throw new GitReadError("git_repo_denied", "the workspace root has no .git directory (the reader does not look in parent directories)");
      }
      if (gitStat.kind === "symlink") throw new GitReadError("git_repo_denied", "the workspace's .git is a symbolic link");
      if (gitStat.kind === "file") throw new GitReadError("git_repo_denied", "the workspace's .git is a file (a linked worktree or submodule); the reader does not follow gitdir:");
      if (gitStat.kind !== "dir") throw new GitReadError("git_repo_denied", "the workspace's .git is not a directory");
      return new ConfinedRepositoryFiles(workspaceRootReal, opts);
    }
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(path.join(workspaceRootReal, ".git"));
    } catch {
      throw new GitReadError("git_repo_denied", "the workspace root has no .git directory (the reader does not look in parent directories)");
    }
    if (stat.isSymbolicLink()) throw new GitReadError("git_repo_denied", "the workspace's .git is a symbolic link");
    if (stat.isFile()) throw new GitReadError("git_repo_denied", "the workspace's .git is a file (a linked worktree or submodule); the reader does not follow gitdir:");
    if (!stat.isDirectory()) throw new GitReadError("git_repo_denied", "the workspace's .git is not a directory");
    return new ConfinedRepositoryFiles(workspaceRootReal, opts);
  }

  private relOf(rel: GitRelPath): string {
    if (!isGitRelPath(rel)) throw new GitReadError("git_repo_denied", `repository path ${rel} is not a plain relative path`);
    if (hasEdgeWhiteSpaceComponent(rel)) {
      throw new GitReadError("git_repo_unsupported", `repository path ${JSON.stringify(rel)} has a component that starts or ends with white space`);
    }
    return `${this.gitDir}/${rel}`;
  }

  private withFile<T>(rel: GitRelPath, use: (fd: number, size: number) => T): T | null {
    const workspaceRel = this.relOf(rel);
    let opened: { readonly fd: number; readonly size: number };
    try {
      opened = openWorkspaceFileC4(this.root, workspaceRel, { ...this.opts, isDenied: isDeniedRepositoryPath });
    } catch (error) {
      if (isMissing(error)) return null;
      return translate(error, rel);
    }
    try {
      return use(opened.fd, opened.size);
    } finally {
      fs.closeSync(opened.fd);
    }
  }

  readGitFile(rel: GitRelPath, maxBytes: number): Buffer | null {
    return this.withFile(rel, (fd, size) => {
      if (size > maxBytes) throw new GitReadError("git_budget_exceeded", `repository file ${rel} is over ${String(maxBytes)} bytes`);
      return readExactly(fd, 0, size, rel);
    });
  }

  readGitRange(rel: GitRelPath, offset: number, length: number): Buffer {
    const bytes = this.withFile(rel, (fd, size) => {
      if (offset < 0 || length < 0 || offset + length > size) throw new GitReadError("git_read_failed", `repository file ${rel} is shorter than the read`);
      return readExactly(fd, offset, length, rel);
    });
    if (!bytes) throw new GitReadError("git_read_failed", `repository file ${rel} disappeared`);
    return bytes;
  }

  gitFileSize(rel: GitRelPath): number | null {
    return this.withFile(rel, (_fd, size) => size);
  }

  gitFileMtime(rel: GitRelPath): FileTime | null {
    return this.withFile(rel, (fd) => {
      const ns = fs.fstatSync(fd, { bigint: true }).mtimeNs;
      return { sec: Number(ns / 1_000_000_000n), nsec: Number(ns % 1_000_000_000n) };
    });
  }

  /**
   * Names in a repository directory, read through a held descriptor (held-directory.ts), so a directory swapped for a link while
   * the read runs is never followed (workspaces-q0ygw.9b F1). Names only: every file is still opened through the C4 opener.
   */
  listGitDir(rel: GitRelPath, maxEntries: number): readonly string[] | null {
    const workspaceRel = this.relOf(rel);
    const platform = this.opts.platform ?? process.platform;
    let names: string[] | null;
    try {
      const dir = walkSafePathUnderRoot(this.root, workspaceRel, false, isDeniedRepositoryPath);
      if (platform === "darwin") {
        const entries = darwinListHeldDir(this.root, workspaceRel, maxEntries, this.opts);
        names = entries === null ? null : entries.map((e) => e.name);
      } else {
        names = withHeldDirectory(dir, this.opts, (via) => fs.readdirSync(via));
      }
    } catch (error) {
      if (isMissing(error)) return null;
      return translate(error, rel);
    }
    if (names === null) return null;
    if (names.length > maxEntries) throw new GitReadError("git_budget_exceeded", `repository directory ${rel} has more than ${String(maxEntries)} entries`);
    return names.sort();
  }
}

/** Per-call limits for a git read (workspaces-q0ygw.9a design v1: object size, delta depth, bytes per call, wall clock). */
export interface GitReadLimits {
  readonly maxObjectBytes: number;
  readonly maxDeltaDepth: number;
  readonly maxBytesRead: number;
  readonly timeoutMs: number;
}

export const GIT_READ_LIMITS: GitReadLimits = {
  maxObjectBytes: 8_388_608,
  maxDeltaDepth: 50,
  maxBytesRead: 67_108_864,
  timeoutMs: 5_000,
};

export interface ConfinedGitReadOptions extends ConfinedRepositoryFilesOptions {
  readonly clock?: MonotonicClock | undefined;
  readonly limits?: Partial<GitReadLimits>;
}

/** Run one read-only git verb against the workspace's own repository and work tree, with no git process. */
export function runConfinedGitRead(workspaceRootReal: string, argv: readonly string[], opts: ConfinedGitReadOptions = {}): GitReadResult {
  return readGit(() => ConfinedRepositoryFiles.open(workspaceRootReal, opts), workspaceRootReal, argv, opts);
}

/** The same for a linked worktree that lies inside `repositoryRootReal` and is registered in its metadata directory. */
export function runConfinedWorktreeGitRead(
  repositoryRootReal: string,
  worktreeRoot: string,
  argv: readonly string[],
  opts: ConfinedGitReadOptions = {},
): GitReadResult {
  return readGit(() => ConfinedRepositoryFiles.openWorktree(repositoryRootReal, worktreeRoot, opts), worktreeRoot, argv, opts);
}

function readGit(open: () => RepositoryFiles, workTree: string, argv: readonly string[], opts: ConfinedGitReadOptions): GitReadResult {
  const limits: GitReadLimits = { ...GIT_READ_LIMITS, ...opts.limits };
  const clock = opts.clock ?? nodeMonotonicClock;
  const files = open();
  const repo = Repository.open(files, {
    maxObjectBytes: limits.maxObjectBytes,
    maxDeltaDepth: limits.maxDeltaDepth,
    maxBytesRead: limits.maxBytesRead,
    deadlineMs: clock.nowMs() + limits.timeoutMs,
    clock,
  }, nodeZlibInflater);
  return runGitRead({ repo, workTree, workTreeFiles: new ConfinedWorkTreeFiles(workTree, opts) }, argv);
}
