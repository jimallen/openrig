// workspaces-q0ygw.9b F1: read a directory through a descriptor the seat cannot swap. A directory read by path (readdir, or an
// lstat/readlink of a name inside it) follows whatever the path names at that instant, so a background process that renames a
// directory away, puts a symbolic link to an outside directory in its place and restores it can make one read land outside the
// workspace root. Here the directory is opened once (O_DIRECTORY|O_NOFOLLOW), the open descriptor is proved to be the walked
// directory (Linux: readlink of /proc/self/fd/<fd>, which names the open file and is never opened), and every read goes through
// /proc/self/fd/<fd>, which resolves to the open directory however its path changes afterwards. Platforms without /proc/self/fd
// are refused (fail closed).
import fs from "node:fs";

export interface HeldDirectoryOptions {
  readonly platform?: NodeJS.Platform | undefined;
  /** Reads the /proc/self/fd/<fd> link only; tests use it to change the directory once the descriptor is held. */
  readonly readlinkSync?: ((p: string) => string) | undefined;
}

const O_DIRECTORY = typeof fs.constants.O_DIRECTORY === "number" ? fs.constants.O_DIRECTORY : 0;
const O_NOFOLLOW = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;

/** True where directories can be read through a held descriptor (Linux, /proc/self/fd). Everywhere else the git reader refuses. */
export function readsHeldDirectories(platform: NodeJS.Platform): boolean {
  return platform === "linux" && O_DIRECTORY !== 0 && O_NOFOLLOW !== 0;
}

function errorCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
}

/**
 * Run `use` with a path that reaches `dirAbs` through a held descriptor, or return null when `dirAbs` is absent, not a
 * directory, or a symbolic link (nothing is read then). Throws `held_directory_unsupported:` where /proc/self/fd is not
 * available, and `directory_moved:` when the descriptor is not the directory `dirAbs` named when it was walked.
 */
export function withHeldDirectory<T>(dirAbs: string, opts: HeldDirectoryOptions, use: (via: string) => T): T | null {
  const platform = opts.platform ?? process.platform;
  if (!readsHeldDirectories(platform)) {
    throw new Error(`held_directory_unsupported: reading a directory needs /proc/self/fd, which ${platform} does not provide`);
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
