// workspaces-wm5tu: proves on disk the repository a seat's layout names, and sends a seat's repository reads to that repository or one of
// its linked worktrees. Read-only: it grants a root, and every read under that root still goes through the C4 walker and opener.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GitReadResult } from "../domain/code-mode-exec/git-read/verbs.js";
import { repositoryOfSeatLayout, seatGitCall } from "../domain/code-mode-exec/ports.js";
import { runConfinedGitRead, runConfinedWorktreeGitRead, type ConfinedGitReadOptions } from "./confined-repository-files.js";

function lstatOrNull(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file);
  } catch {
    return null;
  }
}

function homeDirectory(): string {
  const home = os.homedir();
  try {
    return fs.realpathSync.native(home);
  } catch {
    return path.resolve(home);
  }
}

/**
 * The root of the repository that encloses a seat in <repository>/.workspaces/<seat>, or null. `seatRootReal` is a real path, so its
 * parents are too. The repository's .git must be a real directory, never a link or a gitdir: file.
 */
export function enclosingRepositoryOf(seatRootReal: string): string | null {
  const repository = repositoryOfSeatLayout(seatRootReal, homeDirectory());
  if (repository === null) return null;
  const gitDir = path.join(repository, ".git");
  if (!lstatOrNull(gitDir)?.isDirectory() || !lstatOrNull(path.join(gitDir, "HEAD"))?.isFile()) return null;
  return repository;
}

/** One repository read for a seat. With no enclosing repository, only the seat root's own .git is read. */
export function runSeatGitRead(
  seatRootReal: string,
  repository: string | null,
  argv: readonly string[],
  opts: ConfinedGitReadOptions,
): GitReadResult {
  if (repository === null) return runConfinedGitRead(seatRootReal, argv, opts);
  const seatHasOwn = lstatOrNull(path.join(seatRootReal, ".git")) !== null;
  const call = seatGitCall({ seatRoot: seatRootReal, repository, seatHasOwn }, argv);
  return call.target.kind === "root"
    ? runConfinedGitRead(call.target.path, call.argv, opts)
    : runConfinedWorktreeGitRead(repository, call.target.path, call.argv, opts);
}
