import { randomBytes } from "node:crypto";
import fsSync, { promises as fs } from "node:fs";
import { guardedFileOpsFrom } from "./node-credential-file-ops.js";
import { errnoCode } from "./node-errno.js";
import type { CodexSeatHomeFs, FolderMaking, NameClaim, NameRemoval } from "../domain/provider/codex/codex-seat-home.js";

// workspaces-ca02.4: the seat home's answers in its own words are mapped here, once. EEXIST and ENOENT have a domain answer; any other
// failure (another errno, an Error with no code, anything thrown that is not an Error) is rethrown exactly as it came.

/** A new name: EEXIST is taken, ENOENT is missing. */
export async function nameClaimOf(attempt: () => Promise<void>): Promise<NameClaim> {
  try {
    await attempt();
    return { kind: "claimed" };
  } catch (err) {
    const code = errnoCode(err);
    if (code === "EEXIST") return { kind: "taken" };
    if (code === "ENOENT") return { kind: "missing" };
    throw err;
  }
}

/** A removal: ENOENT is absent. */
export async function nameRemovalOf(attempt: () => Promise<void>): Promise<NameRemoval> {
  try {
    await attempt();
    return { kind: "removed" };
  } catch (err) {
    if (errnoCode(err) === "ENOENT") return { kind: "absent" };
    throw err;
  }
}

/** One folder: EEXIST is exists only when the existing entry resolves to a directory (not_a_directory otherwise);
 *  ENOENT is parent_missing with the platform's message. */
export async function folderMakingOf(
  attempt: () => Promise<unknown>,
  isExistingDirectory: () => Promise<boolean>,
): Promise<FolderMaking> {
  try {
    await attempt();
    return { kind: "made" };
  } catch (err) {
    const code = errnoCode(err);
    if (code === "EEXIST" && err instanceof Error) {
      if (await isExistingDirectory()) return { kind: "exists" };
      return { kind: "not_a_directory", message: `${err.message} (not a directory)` };
    }
    if (code === "ENOENT" && err instanceof Error) return { kind: "parent_missing", message: err.message };
    throw err;
  }
}

// Each call reads fs.link / fs.symlink / fs.unlink / fs.mkdir when it runs, so a test that spies on node:fs still reaches it.
export const nodeCodexSeatHomeFs: CodexSeatHomeFs = {
  guardedFiles: guardedFileOpsFrom(
    fsSync,
    () => (typeof process.getuid === "function" ? process.getuid() : -1),
    () => randomBytes(6).toString("hex"),
    () => process.pid,
  ),
  readlink: (p) => fs.readlink(p),
  symlink: (target, p) => fs.symlink(target, p),
  claimHardLink: (src, dest) => nameClaimOf(() => fs.link(src, dest)),
  claimSymlink: (target, p) => nameClaimOf(() => fs.symlink(target, p)),
  removeName: (p) => nameRemovalOf(() => fs.unlink(p)),
  makeFolder: (p, mode) => folderMakingOf(
    () => fs.mkdir(p, { mode }),
    async () => {
      try {
        return (await fs.stat(p)).isDirectory();
      } catch (statErr) {
        const statCode = errnoCode(statErr);
        if (statCode === "ENOENT" || statCode === "ENOTDIR" || statCode === "ELOOP") return false;
        throw statErr;
      }
    },
  ),
  lstat: (p) => fs.lstat(p),
  realpath: (p) => fs.realpath(p),
  mkdir: (p, opts) => fs.mkdir(p, opts),
  copyFile: (src, dest) => fs.copyFile(src, dest),
  readdir: (p) => fs.readdir(p),
};
