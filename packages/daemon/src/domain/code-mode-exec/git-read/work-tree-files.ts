// workspaces-q0ygw.9b: the outbound port through which the reader sees the work tree. The domain names a path relative to the
// work-tree root and never sees an absolute path. No path component is followed through a symbolic link: a link is reported as
// a link, and a path below one does not exist, as git treats it (has_symlink_leading_path). The adapter opens every file through
// the confined opener (C4) and refuses the repository's own `.git`, which the reader reaches only through RepositoryFiles.

/** A path relative to the work-tree root, made only by the reader: slash-separated, no empty, "." or ".." component. */
export type WorkTreePath = string;

export type WorkTreeKind = "file" | "symlink" | "dir" | "other";

/** What git's stat cache compares (match_stat_data), plus the kind and the executable bit. Times are seconds + nanoseconds. */
export interface WorkTreeStat {
  readonly kind: WorkTreeKind;
  readonly size: number;
  readonly executable: boolean;
  readonly ctimeSec: number;
  readonly ctimeNsec: number;
  readonly mtimeSec: number;
  readonly mtimeNsec: number;
  readonly dev: number;
  readonly ino: number;
  readonly uid: number;
  readonly gid: number;
}

export interface WorkTreeEntry {
  readonly name: string;
  readonly kind: WorkTreeKind;
}

/** What receives a file read in pieces: its size, once and first, then its bytes in order. A piece is valid only during the call. */
export interface WorkTreeFileSink {
  begin(size: number): void;
  piece(bytes: Uint8Array): void;
}

export interface WorkTreeFiles {
  /** The entry's own status (never through a link), or null when it, or a directory above it, is absent or is not a directory. */
  stat(rel: WorkTreePath): WorkTreeStat | null;
  /** A regular file's bytes, or null when absent. Over `maxBytes`: git_budget_exceeded. */
  readFile(rel: WorkTreePath, maxBytes: number): Buffer | null;
  /** A regular file of any size, handed to `sink` in bounded pieces; false, with the sink untouched, when absent. */
  readFileInPieces(rel: WorkTreePath, sink: WorkTreeFileSink): boolean;
  /** A symbolic link's own text (its target, unresolved), or null when absent or not a link. */
  readLink(rel: WorkTreePath): Buffer | null;
  /** A directory's entries ("" is the root), sorted by name, or null when absent. At most `maxEntries`, else git_budget_exceeded. */
  listDir(rel: WorkTreePath, maxEntries: number): readonly WorkTreeEntry[] | null;
}

const COMPONENT = /^[^/\0]+$/;

/**
 * True when `rel` is a work-tree path the reader may ask for. No component may be `.git` in any case: git never reads inside a
 * `.git` (the repository's own, or a nested repository's), and the index cannot name such a path (verify_path).
 */
export function isWorkTreePath(rel: string): boolean {
  if (rel.length === 0 || rel.startsWith("/")) return false;
  return rel.split("/").every((part) => COMPONENT.test(part) && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}
