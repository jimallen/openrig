// workspaces-egy6.1 S1 (HEX-001): the bundle context's outbound ports, in the bundle's own words. The rules (what an archive entry may be,
// what makes a bundle's content intact, when an extraction directory may be deleted, which paths conflict on install) stay in this
// folder and call these ports; nothing a port does decides a rule. Adapters (src/adapters/node-bundle-*.ts) implement them over
// node:fs and tar, and startup.ts is the only place that builds them.
import type { SkillsRouterFsOps } from "./bundle-skills-router.js";
import type { PluginsRouterFsOps } from "./bundle-plugins-router.js";
import type { WorkflowSpecsRouterFsOps } from "./bundle-workflow-specs-router.js";
import type { ContextPacksRouterFsOps } from "./bundle-context-packs-router.js";
import type { AgentImagesRouterFsOps } from "./bundle-agent-images-router.js";

/** What an archive entry is, in the bundle's words. Every archive type the bundle does not name is `other` and is judged by its path. */
export type ArchiveEntryKind = "file" | "directory" | "symlink" | "hardlink" | "fifo" | "character-device" | "block-device" | "other";

export interface ArchiveEntry {
  readonly path: string;
  readonly kind: ArchiveEntryKind;
}

/**
 * The .rigbundle as a container (a gzip archive behind it).
 * Invariants: `create` writes exactly the entries it is given, in the order given, with no machine-specific owner data and the given
 * time on every entry, so the same entries and the same time give the same bytes (the caller sorts and fixes the time); `listEntries`
 * reports every entry and judges none; `extract` writes only the entries `accept` returns true for.
 */
export interface BundleArchiveStore {
  create(input: { stagingDir: string; archivePath: string; entries: readonly string[]; modifiedTime: Date }): Promise<void>;
  listEntries(archivePath: string): Promise<readonly ArchiveEntry[]>;
  extract(input: { archivePath: string; outputDir: string; accept: (entry: ArchiveEntry) => boolean }): Promise<void>;
}

/** What a path is, read without following a link at the path itself. */
export type PathKind = "file" | "directory" | "link" | "other" | "absent";

/** What `identityOf` answers: the directory's identity, or that nothing is there, or that something else is. */
export type DirectoryIdentity = { kind: "directory"; id: string } | { kind: "absent" } | { kind: "not-a-directory" };

export type FileWithoutFollowing = { kind: "read"; bytes: Uint8Array; size: number } | { kind: "refused"; reason: "link" | "not-a-file" | "too-large" | "unreadable" };

export interface DirectoryListing {
  readonly name: string;
  readonly kind: PathKind;
}

/**
 * Reading a bundle's source, an extracted bundle, or a project the bundle will carry. It never writes.
 * Invariants: `readFileWithoutFollowing` refuses a link and never reads through it; `identityOf` follows nothing and answers `absent`
 * only for an absent path (any other failure is thrown); `listFiles` and `listDirectory` promise no order.
 */
export interface BundleFileReader {
  /** Whether anything is reachable at the path (a link to nothing is not); false for any failure to look, never throws. */
  exists(path: string): boolean;
  /** The kind at the path itself (a link is `link`), or `followLinks` to answer for what the link points at. */
  kind(path: string, options?: { followLinks: boolean }): PathKind;
  readText(path: string): string;
  readBytes(path: string): Uint8Array;
  /** Every regular file under `root` as a `/`-separated relative path; links are not followed. */
  listFiles(root: string): readonly string[];
  /** One directory level. */
  listDirectory(path: string): readonly DirectoryListing[];
  /** The path with every link resolved; throws when the path does not exist. */
  realPath(path: string): string;
  /** The same, resolved by the operating system (the form recorded install roots use). */
  nativeRealPath(path: string): string;
  /** Opens the path without following a link, and reads it only when it is a regular file of at most `maxBytes`. */
  readFileWithoutFollowing(path: string, maxBytes: number): FileWithoutFollowing;
  identityOf(path: string): DirectoryIdentity;
}

/**
 * Staging, extracting into, backing up and installing into a directory.
 * Invariants: `copyForBackup` never overwrites, never follows a link, keeps timestamps, and leaves the originals untouched on failure;
 * `removeTree` deletes what it is told and decides nothing (the caller proves the target first); `writeFile` with a mode leaves the
 * file with at least that mode whatever the process umask.
 */
export interface BundleFileWriter {
  ensureDirectory(path: string): void;
  writeFile(path: string, content: string | Uint8Array, options?: { mode?: number }): void;
  copyFile(from: string, to: string): void;
  copyForBackup(from: string, to: string): void;
  /** Recursive. An absent path is not an error unless `failIfAbsent`. */
  removeTree(path: string, options?: { failIfAbsent?: boolean }): void;
  makeUniqueDirectory(parent: string, prefix: string): string;
}

/**
 * The file operations the five content routers copy a bundle's skills, plugins, workflow specs, context packs and agent images with
 * (each router declares its own narrow set). Built by the adapter, never in the domain (build-arch R6).
 */
export interface BundleRouterFiles {
  skills: SkillsRouterFsOps;
  plugins: PluginsRouterFsOps;
  workflowSpecs: WorkflowSpecsRouterFsOps;
  contextPacks: ContextPacksRouterFsOps;
  agentImages: AgentImagesRouterFsOps;
}
