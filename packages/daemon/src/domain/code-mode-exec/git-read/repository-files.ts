// workspaces-q0ygw.9a: the outbound port through which the repository reader reaches files. The domain names a file by its path
// relative to the workspace's own `.git` directory and never sees an absolute path. The adapter opens every file through the
// confined opener (C4), so each file read is proved inside the workspace root whatever changes on disk during the call.

import type { MonotonicClock } from "../../monotonic-clock.js";

/** A path relative to `.git`, made only by the reader itself: slash-separated, no empty, "." or ".." component. */
export type GitRelPath = string;

export interface RepositoryFiles {
  /** The whole file, or null when it does not exist. Over `maxBytes`: GitReadError git_budget_exceeded. */
  readGitFile(rel: GitRelPath, maxBytes: number): Buffer | null;
  /** `length` bytes from `offset`, or null when the file does not exist (any more). A short file is GitReadError git_read_failed. */
  readGitRange(rel: GitRelPath, offset: number, length: number): Buffer | null;
  /** The file's size, or null when it does not exist. */
  gitFileSize(rel: GitRelPath): number | null;
  /** The file's modification time, or null when it does not exist (9b: git's racy-entry check compares it with each index entry). */
  gitFileMtime(rel: GitRelPath): FileTime | null;
  /** The names in a directory, or null when it does not exist or is not a directory. At most `maxEntries`, else git_budget_exceeded. */
  listGitDir(rel: GitRelPath, maxEntries: number): readonly string[] | null;
}

export interface FileTime {
  readonly sec: number;
  readonly nsec: number;
}

/** Per-call limits. `clock` is the caller's monotonic clock, so the domain reads no ambient time. */
export interface GitReadBudget {
  readonly maxObjectBytes: number;
  readonly maxDeltaDepth: number;
  readonly maxBytesRead: number;
  readonly deadlineMs: number;
  readonly clock: MonotonicClock;
}

const COMPONENT = /^[^/\0]+$/;

/** True when `rel` is a path the reader may ask for: relative, slash-separated, no empty, "." or ".." component. */
export function isGitRelPath(rel: string): boolean {
  if (rel.length === 0 || rel.startsWith("/")) return false;
  return rel.split("/").every((part) => COMPONENT.test(part) && part !== "." && part !== "..");
}

/**
 * True when some component of `rel` starts or ends with white space as String#trim defines it (ASCII and Unicode spaces,
 * line terminators, U+FEFF). The workspace walker trims the path it is given, so such a path would name a different file:
 * `refs/heads/main<U+00A0>` would open `refs/heads/main`, and `dir /x.txt` would open `dir/x.txt`. The confined adapters
 * refuse it rather than answer for the trimmed name.
 */
export function hasEdgeWhiteSpaceComponent(rel: string): boolean {
  return rel.split("/").some((part) => part.trim() !== part);
}

/**
 * The path rule the repository adapter opens with, in place of the workspace secret-file denylist. The reader opens only its
 * own `.git` directory and never returns a raw repository file: it returns parsed objects, refs and config keys, and the secret
 * denylist is applied where content leaves, to the path a blob is named by (C2). Anything not under `.git/` stays denied.
 */
export function isDeniedRepositoryPath(workspaceRel: string): boolean {
  const normalized = workspaceRel.replace(/\\/g, "/");
  if (!normalized.startsWith(".git/")) return true;
  return !isGitRelPath(normalized.slice(5));
}
