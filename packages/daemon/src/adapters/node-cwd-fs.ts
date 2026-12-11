// node:fs as the seat-folder rule's path looks (workspaces-iqdj). The one place node's errno codes for a seat folder are read: ENOENT is
// "absent", ENOTDIR "parent_not_directory", and any other failure "unreadable" with node's code (or message) as the reason, never "absent".
import { existsSync, lstatSync, statSync } from "node:fs";
import type { CwdFs, PathKind } from "../domain/cwd-resolution.js";

/** A failed stat or lstat in the rule's words. */
export function pathKindOfFailure(err: unknown): PathKind {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "ENOENT") return { kind: "absent" };
  if (code === "ENOTDIR") return { kind: "parent_not_directory" };
  return { kind: "unreadable", reason: typeof code === "string" ? code : err instanceof Error ? err.message : String(err) };
}

/** stat: every link followed. */
export function nodeKindFollowingLinks(path: string): PathKind {
  try {
    return statSync(path).isDirectory() ? { kind: "directory" } : { kind: "other" };
  } catch (err) {
    return pathKindOfFailure(err);
  }
}

/** lstat: the name itself. */
export function nodeKindOfEntry(path: string): PathKind {
  try {
    const st = lstatSync(path);
    return st.isSymbolicLink() ? { kind: "link" } : st.isDirectory() ? { kind: "directory" } : { kind: "other" };
  } catch (err) {
    return pathKindOfFailure(err);
  }
}

export const nodeCwdFs: CwdFs = {
  exists: existsSync,
  kindFollowingLinks: nodeKindFollowingLinks,
  kindOfEntry: nodeKindOfEntry,
};
