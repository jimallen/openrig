import nodePath from "node:path";
import type { GuardedReadOps } from "./credential-file.js";
import { checkGuardedFileWith, type GuardedFileCheck, type GuardedFileKind } from "./culture-file-guard.js";

/**
 * TRUST BOUNDARY (read this before changing anything here). Same decision as culture-file-guard.ts and
 * agent-ref-guard.ts.
 *
 * The caller of `/api/bundles/create` is TRUSTED, so there is no folder allowlist and none is added here.
 * These checks guard against ACCIDENTS and SWAPS while bundle create copies files out of a folder the author
 * pointed it at (a persona folder, a docs or startup file, a skill/plugin/context-pack/agent-image tree):
 * a symlink that leads out of the folder, a FIFO or device that would stall the daemon's synchronous read, a
 * runaway file, a hard link that aliases some other file.
 *
 * Every file that goes into a bundle from such a folder is read through checkGuardedFile (one descriptor opened
 * with O_NOFOLLOW|O_NONBLOCK: a regular file, one link, at most VENDORED_FILE_MAX_BYTES), and its real path
 * must be inside its root. WHICH root: a persona folder is confined to its own folder; the author bundle.yaml's
 * skill, plugin, context-pack and agent-image trees (and bundle.yaml itself) are confined to the bundle SOURCE
 * root, so a link between two folders of the same source tree is followed. A symlink that stays inside the root
 * is followed and bundled as the regular file it points to; one that leaves it is REFUSED, not skipped, exactly
 * as a culture file or a docs file that resolves outside the rig root is refused, so a bundle never silently
 * lacks a file the author expected in it. The refusal is a caller-correctable 400. A symlink cycle inside an
 * author tree is refused too (it would otherwise walk forever). Each folder's files together may not exceed
 * VENDORED_TREE_MAX_BYTES.
 *
 * Author trees are written from the bytes the guarded pass already read (never re-read by cpSync, which would
 * reopen the swap window and, on Node 26, does not dereference file symlinks at all), with the source mode bits.
 *
 * RESIDUAL: a CONTENT swap of a regular, single-link, in-root, under-cap file between the check and the read
 * of that same file still goes through (one descriptor, so only the bytes the trusted caller could have named
 * anyway). A legacy tree with no guard seam (an in-memory test filesystem) is read with a plain read.
 *
 * Caps, measured 2026-10-15 (read-only): the persona folders of the deployed release (8 folders) and OpenRig's
 * built-ins (19 folders), the jims-team and demo folders: the largest single file is 61,540 bytes (a built-in
 * migration script) and the largest folder is 457,700 bytes in 56 files (the built-in `shared` persona); the
 * release's largest file is 34,570 bytes. The largest docs/startup file declared by any of the 11 rig specs is
 * 6,586 bytes. 1 MiB per file is ~17x the largest file and 8 MiB per folder is ~18x the largest folder, both far
 * below a credential bundle, a database or a log, and the 1 MiB matches the per-file limit bundle inspect
 * already applies.
 */
export const VENDORED_FILE_MAX_BYTES: number = 1024 * 1024;
export const VENDORED_TREE_MAX_BYTES: number = 8 * 1024 * 1024;
/**
 * `--project-dir` carries a whole project workspace (SPEC.md, missions and slices), not one skill, so its tree
 * cap is twice the author-tree cap. The per-file cap and entry cap are shared. Measured 2026-10-15 (read-only):
 * the repo and this machine's ~/Code hold NO project.yaml folder to measure (0 found), and the real workspaces
 * under ~/.openrig were not read, so this figure is a judgment, not a measurement: 16 MiB is 2x the author cap.
 * The built-in context packs, for scale, are at most 127,413 bytes in total.
 */
export const VENDORED_PROJECT_TREE_MAX_BYTES: number = 16 * 1024 * 1024;
/** Every file of one carried context pack together: a pack is a manifest and the files it names. */
export const VENDORED_CONTEXT_PACK_MAX_BYTES: typeof VENDORED_TREE_MAX_BYTES = VENDORED_TREE_MAX_BYTES;

export const VENDORED_FILE_KIND: GuardedFileKind = {
  label: "bundled file",
  maxBytes: VENDORED_FILE_MAX_BYTES,
  notFoundHint: "a listed file could not be resolved (a broken symlink?); remove it or fix the link",
  notRegularHint: "a bundled folder may hold only regular files and symlinks to regular files inside it (no directories-as-files, pipes, devices or sockets)",
  article: "a bundled file",
};

/** A file or folder bundle create will not copy. A caller-correctable input error (route: 400). */
export class VendoredFileRefused extends Error {}

/**
 * Why a bundled file could not be had, in the bundle's own words (workspaces-ca02.5): `missing` (a removed file, a link that leads
 * nowhere), `inaccessible` (permission denied, or a file the guarded read could not open), or `unresolvable` (any other failure).
 * Only `missing` and `inaccessible` are recoverable: a declared skill that is missing or inaccessible becomes a warning.
 */
export type VendoredFileUnavailableReason = "missing" | "inaccessible" | "unresolvable";

/** Whether bundle create may carry on past a file it could not read: missing or inaccessible, never an unresolvable failure. */
export function isRecoverableVendoredFailure(reason: VendoredFileUnavailableReason): boolean {
  return reason === "missing" || reason === "inaccessible";
}

/**
 * A file that is missing or unreadable (a broken symlink, a removed file, a permission error). NOT a policy
 * refusal: it carries its {@link VendoredFileUnavailableReason} so the assembler's recovery path (a declared skill that is missing or
 * inaccessible becomes a warning) can decide, and, as before the guard, it is an ordinary failure (route: 500) when nothing recovers it.
 */
export class VendoredFileUnavailable extends Error {
  readonly reason: VendoredFileUnavailableReason;
  constructor(message: string, reason: VendoredFileUnavailableReason) {
    super(message);
    this.reason = reason;
  }
}

/** Where a bundled file's path really leads, or why it does not: `detail` is the platform's short name for the failure, for the
 *  message only (the domain never compares it). */
export type VendoredRealPath =
  | { kind: "real"; path: string }
  | { kind: "unavailable"; reason: VendoredFileUnavailableReason; detail: string };

/** A bundled file read through the shared guarded file reader, with the bundled-file wording and cap. The node:fs binding is
 *  adapters/node-guarded-file-reader.ts `checkVendoredFile` (workspaces-yx6). */
export function checkVendoredFileWith(
  ops: GuardedReadOps,
  requested: string,
  resolvedPath: string,
  hooks?: { beforeOpen?: () => void; afterRead?: () => void },
): GuardedFileCheck {
  return checkGuardedFileWith(ops, VENDORED_FILE_KIND, requested, resolvedPath, hooks);
}

export function isInsideRoot(root: string, target: string): boolean {
  const rel = nodePath.relative(root, target);
  return rel === "" || (!rel.startsWith(`..${nodePath.sep}`) && rel !== ".." && !nodePath.isAbsolute(rel));
}

/** One entry of a directory the tree walk lists, by its own type (a symlink is reported as a symlink, never followed). */
export interface VendoredDirEntry {
  name: string;
  kind: "directory" | "symlink" | "file" | "other";
}

/**
 * The vendored file port: what the contained read needs (where a path leads, in the bundle's words, and the guarded read). Production passes `productionVendoredReadDeps`
 * from adapters/node-guarded-file-reader.ts (workspaces-yx6), whose `check` is the guarded reader.
 */
export interface VendoredReadDeps {
  /** Where a path really leads; throws as realpath does (the tree walk's and author bundle's own checks). */
  realpath(path: string): string;
  /** Where a bundled file's path really leads, answered in the bundle's words: what the contained read decides on. */
  resolve(path: string): VendoredRealPath;
  check(requested: string, resolvedPath: string): GuardedFileCheck;
}

/** The vendored tree port: the contained read's operations plus what the tree walk lists and follows. */
export interface VendoredTreeDeps extends VendoredReadDeps {
  /** List a directory; throws as readdir does. */
  readDir(path: string): VendoredDirEntry[];
  /** Whether `path` is a directory, following links (stat); throws as stat does (a broken link). */
  isDirectory(path: string): boolean;
}

/**
 * Read one file that is about to be copied into a bundle. `realRoot` is the REAL path of the folder it must
 * stay inside (null when only the guard applies, e.g. a docs file whose rig-root containment is checked by the
 * caller). The real location is checked BEFORE the read, so an outside file is never opened, and again on the
 * path the guarded read actually opened, which covers a link retargeted between the two. Throws
 * {@link VendoredFileRefused} for a policy refusal, {@link VendoredFileUnavailable} (missing / inaccessible / unresolvable) for a file it could not read.
 */
export function readContainedVendoredFile(deps: VendoredReadDeps, realRoot: string | null, requested: string, path: string): Uint8Array {
  return readContainedVendoredFileWithMode(deps, realRoot, requested, path).bytes;
}

/** {@link readContainedVendoredFile} that also returns the permission bits of the file that was read. */
export function readContainedVendoredFileWithMode(deps: VendoredReadDeps, realRoot: string | null, requested: string, path: string): { bytes: Uint8Array; mode: number } {
  const resolved = deps.resolve(path);
  if (resolved.kind === "unavailable") {
    throw new VendoredFileUnavailable(`bundled file "${requested}" could not be resolved (${resolved.detail}); a broken symlink or a removed file`, resolved.reason);
  }
  const real = resolved.path;
  if (realRoot !== null && !isInsideRoot(realRoot, real)) {
    throw new VendoredFileRefused(`bundled file "${requested}" resolves to ${real}, outside its folder ${realRoot}, through a symlink; copy the file into the folder to bundle it`);
  }
  const checked = deps.check(requested, path);
  if (!checked.ok) {
    if (checked.reason === "not_found" || checked.reason === "unreadable") {
      throw new VendoredFileUnavailable(checked.message, checked.reason === "not_found" ? "missing" : "inaccessible");
    }
    throw new VendoredFileRefused(checked.message);
  }
  if (realRoot !== null && !isInsideRoot(realRoot, checked.realPath)) {
    throw new VendoredFileRefused(`bundled file "${requested}" resolves to ${checked.realPath}, outside its folder ${realRoot}, through a symlink; copy the file into the folder to bundle it`);
  }
  return { bytes: checked.raw, mode: checked.mode };
}

/** Running total of the bytes one folder contributes; refuses past VENDORED_TREE_MAX_BYTES. */
export class VendoredTreeBudget {
  private readonly label: string;
  private readonly maxBytes: number;
  private total = 0;
  constructor(label: string, maxBytes: number = VENDORED_TREE_MAX_BYTES) {
    this.label = label;
    this.maxBytes = maxBytes;
  }
  take(bytes: number): void {
    this.total += bytes;
    if (this.total > this.maxBytes) {
      throw new VendoredFileRefused(`${this.label} holds more than ${String(this.maxBytes)} bytes of files; bundle create copies at most that much from one folder`);
    }
  }
}

/** The most entries one vendored tree may list: a symlink fan-out must not walk forever. */
export const VENDORED_TREE_MAX_ENTRIES = 20_000;

export interface VendoredTreeFile {
  relativePath: string;
  bytes: Buffer;
  /** Permission bits of the file that was read. */
  mode: number;
}

export interface CollectVendoredTreeOptions {
  /** REAL path every file and directory link must stay inside. */
  rootReal: string;
  /** REAL path of the directory to walk (inside rootReal). */
  startReal: string;
  /** Start of every tree refusal: "author bundle skill 'skills/s'", "project 'demo'". */
  label: string;
  /** The path shown in a refusal for a tree-relative path. */
  display: (relativePath: string) => string;
  budget: VendoredTreeBudget;
  maxEntries?: number;
  /** The tree port (workspaces-yx6: required, the walk has no filesystem of its own). Production: productionVendoredReadDeps. */
  deps: VendoredTreeDeps;
}

/**
 * Walk one directory tree and read every file through the guarded reader. The ONE collector behind the author
 * skill/plugin trees, `--project-dir` and (per file) the carried context packs. Per file: a regular file, one
 * link, under VENDORED_FILE_MAX_BYTES, inside rootReal, read from one descriptor. Per tree: the budget, an entry
 * cap, and a refusal of a directory link that leaves rootReal or points back at a directory being walked (the
 * chain of REAL ancestors). A pipe, device or socket is refused, never skipped. Returns the bytes that were
 * read; callers write THOSE, never re-read the source.
 */
export function collectVendoredTree(opts: CollectVendoredTreeOptions): VendoredTreeFile[] {
  const deps = opts.deps;
  const maxEntries = opts.maxEntries ?? VENDORED_TREE_MAX_ENTRIES;
  const files: VendoredTreeFile[] = [];
  let entries = 0;
  const walk = (current: string, prefix: string, ancestors: readonly string[]): void => {
    const chain = [...ancestors, current];
    for (const entry of deps.readDir(current).sort((a, b) => a.name.localeCompare(b.name))) {
      if (++entries > maxEntries) {
        throw new VendoredFileRefused(`${opts.label} lists more than ${String(maxEntries)} entries (a symlink fan-out?); bundle a smaller folder`);
      }
      const child = nodePath.join(current, entry.name);
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.kind === "directory") walk(child, relativePath, chain);
      else if (entry.kind === "symlink" && deps.isDirectory(child)) {
        const target = deps.realpath(child);
        if (!isInsideRoot(opts.rootReal, target)) {
          throw new VendoredFileRefused(`${opts.label} has a directory link at '${opts.display(relativePath)}' that resolves to ${target}, outside its folder ${opts.rootReal}; copy the directory into the folder to bundle it`);
        }
        if (chain.includes(target)) {
          throw new VendoredFileRefused(`${opts.label} has a symlink cycle at '${opts.display(relativePath)}' (it points back to ${target}); remove the link`);
        }
        walk(target, relativePath, chain);
      } else if (entry.kind === "file" || entry.kind === "symlink") {
        const read = readContainedVendoredFileWithMode(deps, opts.rootReal, opts.display(relativePath), child);
        const bytes = Buffer.from(read.bytes);
        opts.budget.take(bytes.byteLength);
        files.push({ relativePath, bytes, mode: read.mode });
      } else {
        throw new VendoredFileRefused(`bundled file "${opts.display(relativePath)}" is not a regular file (a pipe, device or socket); a bundled folder may hold only regular files and symlinks to regular files`);
      }
    }
  };
  walk(opts.startReal, "", []);
  return files;
}
