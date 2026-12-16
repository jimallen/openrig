// workspaces-q0ygw.9b F1 & workspaces-xhgb1: read a directory through a descriptor the seat cannot swap. A directory read by
// path (readdir, or an lstat/readlink of a name inside it) follows whatever the path names at that instant, so a background
// process that renames a directory away, puts a symbolic link to an outside directory in its place and restores it (or swaps
// them atomically with APFS RENAME_SWAP) can make one read land outside the workspace root.
//
// - Linux: the directory is opened once (O_DIRECTORY|O_NOFOLLOW), the open descriptor is proved to be the walked directory
//   (readlink of /proc/self/fd/<fd>, which names the open file and is never opened), and every read goes through /proc/self/fd/<fd>.
// - macOS (darwin): the SHA-256-verified prebuilt N-API v8 module walks component-by-component from the canonical workspace root
//   using openat(O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC), enforces an allowed measured filesystem (apfs, hfs, exfat), proves
//   BOTH the root descriptor (including rel="") and the target descriptor by strict byte equality on fcntl(F_GETPATH), performs
//   fdopendir+readdir (stopping at maxEntries+1 in C), fstatat(AT_SYMLINK_NOFOLLOW), or readlinkat solely against the held fd,
//   and closes all directory descriptors inside C before returning. Case-mismatched paths on case-insensitive volumes fail closed
//   with directory_moved (Condition 2).
// - Everywhere else (or on darwin if the verified native module is missing/tampered): refused fail-closed.
import fs from "node:fs";
import type { WorkTreeEntry, WorkTreeStat } from "../domain/code-mode-exec/git-read/work-tree-files.js";
import { getDarwinHeldDir, type DarwinHeldDirAddon } from "./darwin-held-dir.js";

export interface HeldDirectoryOptions {
  readonly platform?: NodeJS.Platform | undefined;
  /** Linux: reads the /proc/self/fd/<fd> link only; tests use it to simulate a moved directory. */
  readonly readlinkSync?: ((p: string) => string) | undefined;
  /** macOS: optional darwin addon override (pass `null` in tests to pin fail-closed refusal when unavailable). */
  readonly darwinAddon?: DarwinHeldDirAddon | null | undefined;
  /** macOS test hook: fires inside the native op after F_GETPATH proof and right before the kernel read. */
  readonly onHeldHook?: (() => void) | undefined;
}

const O_DIRECTORY = typeof fs.constants.O_DIRECTORY === "number" ? fs.constants.O_DIRECTORY : 0;
const O_NOFOLLOW = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;

/** Resolve the SHA-256-verified darwin native module (or test override), returning null when unavailable. */
export function resolveDarwinHeldDir(opts?: Pick<HeldDirectoryOptions, "darwinAddon">): DarwinHeldDirAddon | null {
  return opts?.darwinAddon === undefined ? getDarwinHeldDir() : opts.darwinAddon;
}

/** True where directories can be read through a held descriptor (Linux /proc/self/fd or macOS verified native addon). */
export function readsHeldDirectories(
  platform: NodeJS.Platform,
  opts?: Pick<HeldDirectoryOptions, "darwinAddon">,
): boolean {
  if (platform === "linux") return O_DIRECTORY !== 0 && O_NOFOLLOW !== 0;
  if (platform === "darwin") return resolveDarwinHeldDir(opts) !== null;
  return false;
}

export function heldDirectoryUnsupportedReason(platform: NodeJS.Platform): string {
  if (platform === "darwin") {
    return "the verified macOS held-directory native module is unavailable";
  }
  return `the reader reads directories through /proc/self/fd (Linux) or the verified macOS held-directory module, which ${platform} does not provide`;
}

function errorCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
}

function splitRelComponents(relDir: string): string[] {
  if (relDir === "" || relDir === ".") return [];
  return relDir.split("/").filter(Boolean);
}

/**
 * Linux route: run `use` with a `/proc/self/fd/<fd>` path that reaches `dirAbs` through a held descriptor,
 * or return null when `dirAbs` is absent, not a directory, or a symbolic link.
 */
export function withHeldDirectory<T>(dirAbs: string, opts: HeldDirectoryOptions, use: (via: string) => T): T | null {
  const platform = opts.platform ?? process.platform;
  if (platform !== "linux" || O_DIRECTORY === 0 || O_NOFOLLOW === 0) {
    throw new Error(`held_directory_unsupported: ${heldDirectoryUnsupportedReason(platform)}`);
  }
  let fd: number;
  try {
    fd = fs.openSync(dirAbs, fs.constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return null;
    throw error;
  }
  try {
    const via = `/proc/self/fd/${String(fd)}`;
    const readlink = opts.readlinkSync ?? ((p: string) => fs.readlinkSync(p));
    const target = readlink(via);
    if (target !== dirAbs) throw new Error(`directory_moved: the directory at ${dirAbs} changed while it was opened`);
    return use(via);
  } finally {
    fs.closeSync(fd);
  }
}

function requireDarwinAddon(opts: HeldDirectoryOptions): DarwinHeldDirAddon {
  const platform = opts.platform ?? process.platform;
  if (platform !== "darwin") {
    throw new Error(`held_directory_unsupported: ${heldDirectoryUnsupportedReason(platform)}`);
  }
  const addon = resolveDarwinHeldDir(opts);
  if (!addon) {
    throw new Error(`held_directory_unsupported: ${heldDirectoryUnsupportedReason("darwin")}`);
  }
  return addon;
}

/** macOS route: list directory entries through held openat + F_GETPATH + fdopendir/readdir (stops at maxEntries+1 in C). */
export function darwinListHeldDir(
  rootReal: string,
  relDir: string,
  maxEntries: number,
  opts: HeldDirectoryOptions = {},
): readonly WorkTreeEntry[] | null {
  const addon = requireDarwinAddon(opts);
  return addon.listDir(rootReal, splitRelComponents(relDir), maxEntries, opts.onHeldHook);
}

/** macOS route: lstat a single entry inside a held, F_GETPATH-proved directory via fstatat(AT_SYMLINK_NOFOLLOW). */
export function darwinLstatHeldEntry(
  rootReal: string,
  parentRelDir: string,
  name: string,
  opts: HeldDirectoryOptions = {},
): WorkTreeStat | null {
  const addon = requireDarwinAddon(opts);
  return addon.lstatAt(rootReal, splitRelComponents(parentRelDir), name, opts.onHeldHook);
}

/** macOS route: read a symlink target inside a held, F_GETPATH-proved directory via readlinkat. */
export function darwinReadlinkHeldEntry(
  rootReal: string,
  parentRelDir: string,
  name: string,
  opts: HeldDirectoryOptions = {},
): Buffer | null {
  const addon = requireDarwinAddon(opts);
  return addon.readlinkAt(rootReal, splitRelComponents(parentRelDir), name, opts.onHeldHook);
}
