// workspaces-egy6.1 S2a (HEX-001): the files context's outbound ports. The domain (path-safety, file-read, file-write-service) holds the
// rules; these ports are what it needs from the file system, in the context's own words. One node:fs adapter implements them
// (src/adapters/node-file-io.ts), and an in-memory fake drives the domain tests.
//
// Invariants a port promises, proven by one contract suite over the fake and the real adapter (files-ports-contract.test.ts):
//   - facts() follows links (it is a stat, not an lstat), and answers `unreadable` with the platform's message for any failure.
//   - snapshot() captures a regular file's bytes and identity from one opened file descriptor.
//   - isReadable() is false for a path that is missing or that this process may not read, and never throws.
//   - readDirectory() lists one level, reports a link as `other`, and answers `unreadable` with the platform's message.
//   - realPath() answers undefined when the path cannot be resolved (missing, a loop, no permission).
//   - replaceAtomically(): a reader sees the whole old content or the whole new, never part; the mode given is the mode written;
//     it rechecks the supplied file snapshot immediately before rename, but this is not an atomic compare-and-swap against a later writer;
//     no temp file owned by the operation survives a failure.
//   - createExclusively(): never overwrites; an existing target answers `exists` and is left byte-identical; no temp file survives.

import type { Instant } from "../time-values.js";

export type FileKind = "file" | "directory" | "other";

/** A read the platform refused: its own message (published in error text), whether the path is simply not there, and the platform's short reason
 *  code for a report that publishes it (the domain passes `code` through and never compares it). */
export interface Unreadable { kind: "unreadable"; message: string; absent: boolean; code?: string }

/** A read in the domain's words: the value, or why there is none (nothing at the path, or a refusal named by the platform). */
export type ReadResult<T> = { kind: "read"; value: T } | Unreadable;

/** A port read answered as a ReadResult, with anything it throws taken as a refusal, never as absent: a port that throws fails closed. */
export function readOrRefuse<T>(read: () => ReadResult<T>): ReadResult<T> {
  try {
    return read();
  } catch (err) {
    return { kind: "unreadable", absent: false, message: err instanceof Error ? err.message : String(err) };
  }
}

/** What a stat answers, in the domain's values: the modification time as a canonical Instant, never an fs.Stats. */
export type PathFacts =
  | { kind: FileKind; mtime: Instant; size: number; mode: number }
  | Unreadable;

/** What path-safety needs to judge containment: where a path really is, and what it is. */
export interface PathResolution {
  realPath(path: string): string | undefined;
  facts(path: string): PathFacts;
}

export interface FileIdentity {
  device: string;
  inode: string;
}

/** A file version captured by the domain and checked again by the writer before replacement. */
export interface FileSnapshot {
  identity: FileIdentity;
  mtime: Instant;
  mode: number;
  content: Uint8Array;
}

export type FileSnapshotResult = { kind: "read"; snapshot: FileSnapshot } | { kind: "unreadable"; message: string };

export type ReadBytesResult = { kind: "read"; bytes: Uint8Array } | Unreadable;

/** One name in a directory and what it is. Like a directory listing with file types, it does not follow links: a link is `other`. */
export interface DirectoryEntry { name: string; kind: FileKind }
export type ReadDirectoryResult = { kind: "listed"; entries: DirectoryEntry[] } | Unreadable;

export interface FileReader extends PathResolution {
  exists(path: string): boolean;
  readBytes(path: string): ReadBytesResult;
  /** Read content and identity from one opened file, for conflict-checked replacement. */
  snapshot(path: string): FileSnapshotResult;
  /** Whether this process may read the path (an access check, not a stat): false for a missing or a permission-denied path. */
  isReadable(path: string): boolean;
  /** The names in a directory, in the platform's order, each with its kind (links not followed). */
  readDirectory(path: string): ReadDirectoryResult;
}

/** Bytes to text, UTF-8, keeping a leading byte-order mark (a file read as text keeps it; TextDecoder's default drops it). */
export function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

/** A write that could not complete: which step failed, the platform's message, and the temp file the adapter used (named by the adapter). */
export interface WriteFailure { kind: "failed"; step: "temp_write" | "replace" | "create"; message: string; tempPath: string }

export type ReplaceResult = { kind: "written" } | { kind: "changed"; current: FileSnapshot | null } | WriteFailure;
export type CreateResult = { kind: "created" } | { kind: "exists"; message: string; tempPath: string } | WriteFailure;
export type OverwriteResult = { kind: "overwritten" } | { kind: "failed"; message: string };
export type MakeDirectoryResult = { kind: "made" } | { kind: "failed"; message: string };
export type CopyTreeResult = { kind: "copied" } | { kind: "failed"; message: string };
export type AppendResult = { kind: "appended" } | { kind: "failed"; message: string };

export interface FileWriter {
  /** Replace the target only when its current snapshot still matches; temp write + fsync + rename keeps readers from seeing partial content. */
  replaceAtomically(target: string, content: string, options: { mode: number; expected: FileSnapshot }): ReplaceResult;
  /** Create only if missing, using an explicit mode when supplied: write and sync a temp file, link it to the target, remove the temp file. */
  createExclusively(target: string, content: string, options?: { mode: number }): CreateResult;
  /** Write `content` over an existing file in place (no temp file, no rename), keeping its mode and identity. For a caller that restores a prior text on failure. */
  overwriteInPlace(target: string, content: string): OverwriteResult;
  /** Make a directory and any missing parents; an existing directory is not an error. */
  makeDirectory(path: string): MakeDirectoryResult;
  /** Copy a directory and everything under it to a target that does not exist yet (parents of the target must exist). */
  copyTree(source: string, target: string): CopyTreeResult;
  /** Append one line to a file, making its directory first. */
  appendLine(path: string, line: string): AppendResult;
}

export interface FileIo {
  reader: FileReader;
  writer: FileWriter;
}

/** Narrows a value read from an untyped request context to the files context's file system, without a cast. */
export function isFileIo(value: unknown): value is FileIo {
  return typeof value === "object" && value !== null && "reader" in value && "writer" in value;
}
