// workspaces-je62: the reads the managed skill catalog's reader (catalog scan, skill folder inspection, YAML selections, plugin skills,
// the git-ignore planner) puts to the file tree. The domain owns this port in its own words; the node adapter
// (adapters/skill-catalog-tree-reads.ts) answers with node:fs and judges nothing. The domain keeps what the answers mean: a link in a
// skill folder is refused, a catalog root must be a real directory, a skill is a folder with a SKILL.md.
//
// Each answers as the node:fs call it replaced did, errors included: `lstat`, `readEntries` and the two file reads throw what node throws
// (its `code` kept), `pathExists` and `hasEntry` are false for anything they cannot reach. The domain reads no error code: where a reader
// must tell a missing name from one it cannot look at, it asks the two looks (PathKinds, workspaces-ca02.1), which answer in the
// seat-folder rule's words and never throw; the adapter is the one place the platform's errors are read.

import type { PathKinds } from "../cwd-resolution.js";

/** What lstat says about an entry (never following a link). */
export interface TreeStat {
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  isFile(): boolean;
  /** The permission bits and file type, as lstat's `mode`. */
  readonly mode: number;
}

/** One entry of a folder listing. */
export interface TreeDirent {
  readonly name: string;
  isDirectory(): boolean;
}

/** The looks `kindOfEntry` (the name itself) and `kindFollowingLinks` (the entry at its real path, so never "link"; a dangling link is
 *  "absent") answer what is there in the rule's words: a failure the adapter does not recognise is "unreadable", never "absent". */
export interface CatalogTreeReads extends PathKinds {
  /** The real path of `path`, as the file system resolves it. Throws when it cannot. */
  realpath(path: string): string;
  /** Whether an entry of any kind (a link, a dangling one included) is at `path`. Never throws. */
  hasEntry(path: string): boolean;
  /** Whether something is at `path`, FOLLOWING a link: a dangling link, and any path that cannot be reached, are false. */
  pathExists(path: string): boolean;
  /** lstat: the entry itself, never what a link points to. Throws when nothing is there (ENOENT) or the path cannot be reached. */
  lstat(path: string): TreeStat;
  /** The entries of a folder, with their types. Throws when it is not a readable folder. */
  readEntries(path: string): TreeDirent[];
  /** A file's text, decoded as UTF-8. Throws when it cannot be read. */
  readText(path: string): string;
  /** A file's bytes. Throws when it cannot be read. */
  readBytes(path: string): Uint8Array;
}
