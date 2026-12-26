// workspaces-q0ygw.9a: fixtures for the confined repository reader. Tests (never product code) run the real git CLI to build
// repositories and to act as the differential oracle, always under a private HOME with system and global config off.
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { GitReadError } from "../../src/domain/code-mode-exec/git-read/git-objects.js";
import { isGitRelPath, type GitReadBudget, type RepositoryFiles } from "../../src/domain/code-mode-exec/git-read/repository-files.js";

export interface FixtureRepo {
  readonly root: string;
  readonly gitDir: string;
  git(args: readonly string[], input?: string): string;
  /** git's stdout as bytes, for byte-exact comparison (binary blobs, raw trees). */
  gitBytes(args: readonly string[]): Buffer;
  write(rel: string, content: string | Buffer): void;
  commit(message: string, when: number): string;
  cleanup(): void;
}

export function fixtureEnv(home: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
    TZ: "UTC",
  };
}

export function makeFixtureRepo(options: { readonly format?: "sha1" | "sha256"; readonly branch?: string } = {}): FixtureRepo {
  const base = mkdtempSync(path.join(tmpdir(), "q0ygw9-repo-"));
  const home = path.join(base, "home");
  const root = path.join(base, "work");
  mkdirSync(home);
  mkdirSync(root);
  const env = fixtureEnv(home);
  const git = (args: readonly string[], input?: string): string =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: root, env, input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const gitBytes = (args: readonly string[]): Buffer =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: root, env, maxBuffer: 64 * 1024 * 1024 });
  git(["init", "-q", `--object-format=${options.format ?? "sha1"}`, "-b", options.branch ?? "main"]);
  git(["config", "user.name", "Fixture Author"]);
  git(["config", "user.email", "author@example.test"]);
  // git commands start maintenance in the background, which may repack while a test reads: a test packs only when it says so
  git(["config", "maintenance.auto", "false"]);
  return {
    root,
    gitDir: path.join(root, ".git"),
    git,
    gitBytes,
    write(rel, content) {
      const file = path.join(root, rel);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, content);
    },
    commit(message, when) {
      git(["add", "-A"]);
      const date = `${String(when)} +0100`;
      execFileSync("git", ["-c", "core.hooksPath=/dev/null", "commit", "-q", "--allow-empty", "-m", message], {
        cwd: root,
        env: { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
      });
      return git(["rev-parse", "HEAD"]).trim();
    },
    cleanup() {
      rmSync(base, { recursive: true, force: true });
    },
  };
}

/** A test-side RepositoryFiles over a real `.git` directory. It refuses symlinks and non-repo paths like the real adapter. */
export function dirRepositoryFiles(gitDir: string, reads: string[] = []): RepositoryFiles {
  const resolve = (rel: string): string => {
    if (!isGitRelPath(rel)) throw new GitReadError("git_repo_denied", `path ${rel} is not a repository path`);
    reads.push(rel);
    return path.join(gitDir, rel);
  };
  const kind = (file: string): "file" | "dir" | null => {
    try {
      const stat = lstatSync(file);
      if (stat.isSymbolicLink()) throw new GitReadError("git_repo_denied", "a symlink in the repository");
      return stat.isDirectory() ? "dir" : stat.isFile() ? "file" : null;
    } catch (error) {
      if (error instanceof GitReadError) throw error;
      return null;
    }
  };
  return {
    readGitFile(rel, maxBytes) {
      const file = resolve(rel);
      if (kind(file) !== "file") return null;
      const bytes = readFileSync(file);
      if (bytes.length > maxBytes) throw new GitReadError("git_budget_exceeded", `${rel} is over ${String(maxBytes)} bytes`);
      return bytes;
    },
    readGitRange(rel, offset, length) {
      const file = resolve(rel);
      if (kind(file) !== "file") return null;
      const bytes = readFileSync(file);
      if (offset + length > bytes.length) throw new GitReadError("git_read_failed", `${rel} is shorter than the read`);
      return bytes.subarray(offset, offset + length);
    },
    gitFileSize(rel) {
      const file = resolve(rel);
      return kind(file) === "file" ? lstatSync(file).size : null;
    },
    gitFileMtime(rel) {
      const file = resolve(rel);
      if (kind(file) !== "file") return null;
      const ns = lstatSync(file, { bigint: true }).mtimeNs;
      return { sec: Number(ns / 1_000_000_000n), nsec: Number(ns % 1_000_000_000n) };
    },
    listGitDir(rel, maxEntries) {
      const dir = resolve(rel);
      if (kind(dir) !== "dir") return null;
      const names = readdirSync(dir);
      if (names.length > maxEntries) throw new GitReadError("git_budget_exceeded", `${rel} has more than ${String(maxEntries)} entries`);
      return names;
    },
  };
}

export function testBudget(overrides: Partial<GitReadBudget> = {}): GitReadBudget {
  return {
    maxObjectBytes: 8 * 1024 * 1024,
    maxDeltaDepth: 50,
    maxBytesRead: 256 * 1024 * 1024,
    deadlineMs: Number.MAX_SAFE_INTEGER,
    clock: { nowMs: () => 0 },
    ...overrides,
  };
}

/** A deterministic multi-line text, so successive versions delta against each other in a pack. */
export function versionedText(lines: number, version: number): string {
  const out: string[] = [];
  for (let i = 0; i < lines; i++) out.push(i % 17 === version % 17 ? `line ${String(i)} changed in v${String(version)}` : `line ${String(i)} of the shared body`);
  return `${out.join("\n")}\n`;
}
