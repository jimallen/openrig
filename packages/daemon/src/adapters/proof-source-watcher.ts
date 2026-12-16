// The real-filesystem adapter for the proof source watch's SourceTreeWatcher port (workspaces-o9o.38).
//
// Watching goes through fs.watch. Evidence that a watch is live comes from the kernel, never from the watcher's own
// claim: on Node v22 a recursive fs.watch on Linux is silently dead when no inotify watch can be added (no throw, no
// 'error'), and it reports an entry it could not watch only once a change event arrives. Node arms one inotify watch per
// entry (directories, files, fifos, and symlinks, which the kernel follows; it does not descend a symlinked directory),
// and a file's own watch is what delivers that file's changes (measured: with the directories watched and the file's
// watch failed, editing the file gives no event). So on Linux this adapter lists every entry under a watched tree the
// way Node does and checks each against the watches this process actually holds, read from /proc/self/fdinfo of its
// inotify descriptors. Nothing is written into the watched tree. Other platforms give no such evidence; unwatched()
// returns null there.
//
// workspaces-o9o.133: on Linux this adapter no longer uses Node's recursive fs.watch. Node's recursive arming differs by
// version (measured on sparky, 2026-11-18: 22.23.4 watches every directory and every file; 24.22.3 and 26.13.1 directories
// only), and on 24 and 26 a directory added while no inotify watch can be added makes Node rethrow ENOSPC from its own
// internal handler (node:internal/fs/recursive_watch:177), an uncaught exception that killed the process. So the adapter
// arms one NON-recursive watch per real directory itself (a directory's inotify watch delivers the events of the entries
// in it, so an ordinary file needs no watch of its own), plus one per symlink (the kernel follows it to its target,
// whose edits no directory watch here would see; a symlinked directory is not descended, as Node did not), arms each
// directory or symlink that appears, drops its watches when it goes (so one re-created is armed again), and catches every
// failure itself: an entry it cannot arm is left unwatched, never thrown, and the evidence below names it. Evidence and
// behaviour are then the same on every Node version: directories and symlinks.
//
// An entry that is gone (removed since the listing, or a dangling symlink: ENOENT, ENOTDIR) cannot be watched by
// anyone and is skipped. Any other failure to check an entry, list a directory or read /proc (EACCES behind a
// non-searchable directory, an unreadable /proc) means the evidence is incomplete, so unwatched() throws and the domain
// reports "unavailable" with that cause (verify-qa, o9o.38 review: a symlink to a file behind a non-searchable directory
// was skipped and the claim stayed "watching" while its edits gave no event).
// workspaces-mmgii: on macOS (measured on macOS 27.2 / Node v26.13.0), Node's fs.watch(dir) uses libuv FSEvents for
// both recursive and non-recursive directory watches, which stalls or drops events entirely when multiple watches exist,
// after a watcher is closed, or on in-place file writes. By contrast, fs.watch(file) uses kqueue (EVFILT_VNODE) and
// fires reliably in ~2 ms. So on darwin this adapter never opens a directory fs.watch: it combines bounded per-file
// kqueue watches (for instant push on edits/renames/deletes) with an unref'd adaptive tree-stat reconciler (for new
// files, new subdirectories, symlink retargets, zero-delay replacements, and any files beyond the FD cap). If the root
// or a watched subdirectory becomes unreadable, onError is called so the domain fails closed to "unavailable".
import * as fs from "node:fs";
import nodePath from "node:path";
import type { SourceTreeWatch, SourceTreeWatcher } from "../domain/proof/source-watch.js";
import { nodeProofFs } from "./node-proof-fs.js";

/** Gone, not unreadable: removed since it was listed, or a symlink whose target does not exist. */
function isGone(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}
function errorCode(err: unknown): string {
  return (err as NodeJS.ErrnoException | null)?.code ?? (err instanceof Error ? err.message : String(err));
}

/**
 * "major:minor:inode" for what `path` resolves to (stat follows symlinks, as inotify_add_watch does), from the userspace
 * dev_t fs.stat returns; null when the entry is gone. Throws when it cannot be checked.
 */
function statKey(path: string): string | null {
  let st: fs.BigIntStats;
  try { st = fs.statSync(path, { bigint: true }); } catch (err) {
    if (isGone(err)) return null;
    throw new Error(`could not check ${path}: ${errorCode(err)}`, { cause: err });
  }
  const dev = st.dev;
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn);
  const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xffn);
  return `${String(major)}:${String(minor)}:${String(st.ino)}`;
}

/**
 * Every "major:minor:inode" this process holds an inotify watch on, from the kernel's sdev (major << 20 | minor).
 * A descriptor closed while it is read is skipped; anything else that stops the read throws.
 */
function watchedKeys(procSelf: string): Set<string> {
  const keys: Set<string> = new Set();
  let fds: string[];
  try { fds = fs.readdirSync(nodePath.join(procSelf, "fd")); } catch (err) {
    throw new Error(`could not read this process's inotify watches from ${procSelf}: ${errorCode(err)}`, { cause: err });
  }
  for (const fd of fds) {
    let target: string;
    try { target = fs.readlinkSync(nodePath.join(procSelf, "fd", fd)); } catch (err) {
      if (isGone(err)) continue;
      throw new Error(`could not read ${nodePath.join(procSelf, "fd", fd)}: ${errorCode(err)}`, { cause: err });
    }
    if (target !== "anon_inode:inotify") continue;
    let info: string;
    try { info = fs.readFileSync(nodePath.join(procSelf, "fdinfo", fd), "utf-8"); } catch (err) {
      if (isGone(err)) continue;
      throw new Error(`could not read ${nodePath.join(procSelf, "fdinfo", fd)}: ${errorCode(err)}`, { cause: err });
    }
    for (const line of info.split("\n")) {
      const m = /^inotify wd:\S+ ino:([0-9a-f]+) sdev:([0-9a-f]+)/.exec(line);
      if (!m || m[1] === undefined || m[2] === undefined) continue;
      const sdev = BigInt(`0x${m[2]}`);
      keys.add(`${String(sdev >> 20n)}:${String(sdev & 0xfffffn)}:${String(BigInt(`0x${m[1]}`))}`);
    }
  }
  return keys;
}

/**
 * `dir` and, when recursive, every real directory and every symlink under it: what the Linux tree watch below arms (it
 * descends real directories only, never a symlinked one). A directory gone since it was listed is skipped; one that
 * cannot be listed throws.
 */
function watchedEntries(dir: string, recursive: boolean): string[] {
  const found = [dir];
  if (!recursive) return found;
  const pending = [dir];
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch (err) {
      if (isGone(err)) continue;
      throw new Error(`could not list ${current}: ${errorCode(err)}`, { cause: err });
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const path = nodePath.join(current, entry.name);
      found.push(path);
      if (entry.isDirectory()) pending.push(path);
    }
  }
  return found;
}

/**
 * workspaces-o9o.133: a recursive watch on Linux, built from one non-recursive fs.watch per real directory and per
 * symlink. An entry that cannot be armed (or whose watch reports an error) is left unwatched and a change is reported,
 * so the domain reads the evidence, which names it; nothing here throws past the caller.
 *
 * Each watch is held with the identity it was armed on (through a symlink), never by its path alone: a path removed and
 * created again before the callback runs (an editor's atomic replace, a checkout) is a new file, and the old watch is on
 * the old one. Device and inode do not tell them apart: ext4 gave the new directory the freed inode number in 50 of 50
 * zero-delay replacements (measured on Sparky, Node 22, 24 and 26), so the identity adds the birth time, which differed in
 * all 50. A filesystem that reports no birth time falls back to the change time, which re-arms more often, never less. So every event for a path reconciles it: a directory has its whole subtree re-listed,
 * each entry re-armed whose identity changed and each watch dropped whose path is gone; a symlink is re-armed when its
 * target changed; anything else has the watches under it dropped (verify-sec review: a stale entry kept by path left the
 * replacement and its edits unwatched).
 */
function linuxTreeWatch(root: string, onChange: (filename: string | null) => void): SourceTreeWatch {
  const watches: Map<string, { watcher: fs.FSWatcher; identity: string }> = new Map();
  let closed = false;
  const forget = (path: string) => {
    const held = watches.get(path);
    if (!held) return;
    held.watcher.close();
    watches.delete(path);
  };
  const drop = (dir: string) => {
    for (const path of [...watches.keys()]) if (path === dir || path.startsWith(dir + nodePath.sep)) forget(path);
  };
  const kindOf = (path: string): "directory" | "symlink" | "other" => {
    try { const st = fs.lstatSync(path); return st.isDirectory() ? "directory" : st.isSymbolicLink() ? "symlink" : "other"; } catch { return "other"; }
  };
  const identityOf = (path: string): string | null => {
    let st: fs.BigIntStats;
    try { st = fs.statSync(path, { bigint: true }); } catch { return null; }
    return `${String(st.dev)}:${String(st.ino)}:${st.birthtimeNs !== 0n ? `b${String(st.birthtimeNs)}` : `c${String(st.ctimeNs)}`}`;
  };
  const arm = (path: string) => {
    if (closed) return;
    const identity = identityOf(path);
    const held = watches.get(path);
    if (held && identity !== null && held.identity === identity) return;
    forget(path);
    // Gone, dangling or unreadable: nothing to arm. The evidence decides whether that is a gap (it names an unreadable one).
    if (identity === null) { if (!isGoneOrMissing(path)) onChange(null); return; }
    let w: fs.FSWatcher;
    try {
      w = fs.watch(path, { persistent: false }, (_event, filename) => {
        const name = filename === null ? null : filename.toString();
        if (name === null) { reconcileTree(path); onChange(null); return; }
        const child = nodePath.join(path, name);
        reconcile(child);
        onChange(nodePath.relative(root, child));
      });
    } catch {
      // Not armed (ENOSPC, EACCES, gone): the evidence names this entry; report a change so it is read now.
      onChange(null);
      return;
    }
    const entry = { watcher: w, identity };
    w.on("error", () => {
      // A failed watch is dropped, never thrown; the evidence then names the entry.
      w.close();
      if (watches.get(path) === entry) watches.delete(path);
      onChange(null);
    });
    watches.set(path, entry);
  };
  /** One path, as it is now: a directory with its subtree, a symlink by itself, anything else (or nothing) unwatched. */
  const reconcile = (path: string) => {
    const kind = kindOf(path);
    if (kind === "directory") reconcileTree(path);
    else if (kind === "symlink") { drop(path); arm(path); }
    else drop(path);
  };
  /** A directory and everything under it, re-listed: stale watches go, every entry is armed on its current identity. */
  const reconcileTree = (dir: string) => {
    const present = new Set(watchedEntriesBestEffort(dir));
    for (const path of [...watches.keys()]) {
      if ((path === dir || path.startsWith(dir + nodePath.sep)) && !present.has(path)) forget(path);
    }
    for (const path of present) arm(path);
  };
  reconcileTree(root);
  return { close: () => { closed = true; for (const { watcher } of watches.values()) watcher.close(); watches.clear(); } };
}

/** watchedEntries(dir, true) for arming: a directory that cannot be listed is still armed itself and not descended. */
function watchedEntriesBestEffort(dir: string): string[] {
  try { return watchedEntries(dir, true); } catch { return isGoneOrMissing(dir) ? [] : [dir]; }
}
function isGoneOrMissing(path: string): boolean {
  try { fs.lstatSync(path); return false; } catch (err) { return isGone(err); }
}

const MAX_DARWIN_FILE_WATCHES = 128;
const DARWIN_POLL_MIN_MS = 200;
const DARWIN_POLL_MAX_MS = 2_000;

interface DarwinTreeScan {
  /** Relative path ("" for root) -> stat/link fingerprint string. */
  entries: Map<string, string>;
  /** Watchable regular files and symlinks-to-files in BFS order (shallow files first). */
  fileTargets: string[];
}

function darwinFileIdentity(filePath: string): string | null {
  let st: fs.BigIntStats;
  try { st = fs.statSync(filePath, { bigint: true }); } catch { return null; }
  if (!st.isFile()) return null;
  return `${String(st.dev)}:${String(st.ino)}:${st.birthtimeNs !== 0n ? `b${String(st.birthtimeNs)}` : `c${String(st.ctimeNs)}`}`;
}

function darwinEntryFingerprint(entryPath: string): { fp: string; kind: "directory" | "symlink" | "file" | "other"; watchableFile: boolean } | null {
  let lst: fs.BigIntStats;
  try { lst = fs.lstatSync(entryPath, { bigint: true }); } catch (err) {
    if (isGone(err)) return null;
    throw new Error(`could not stat ${entryPath}: ${errorCode(err)}`, { cause: err });
  }
  if (lst.isDirectory()) {
    return {
      fp: `d:${String(lst.dev)}:${String(lst.ino)}:${lst.birthtimeNs !== 0n ? `b${String(lst.birthtimeNs)}` : `c${String(lst.ctimeNs)}`}`,
      kind: "directory",
      watchableFile: false,
    };
  }
  if (lst.isSymbolicLink()) {
    let target: string;
    try { target = fs.readlinkSync(entryPath); } catch (err) {
      if (isGone(err)) return null;
      throw new Error(`could not read link ${entryPath}: ${errorCode(err)}`, { cause: err });
    }
    try {
      const tst = fs.statSync(entryPath, { bigint: true });
      const tKind = tst.isDirectory() ? "d" : tst.isFile() ? "f" : "o";
      return {
        fp: `l:${target}:${tKind}:${String(tst.dev)}:${String(tst.ino)}:${String(tst.size)}:${String(tst.mtimeNs)}:${String(tst.ctimeNs)}`,
        kind: "symlink",
        watchableFile: tst.isFile(),
      };
    } catch (err) {
      if (isGone(err)) return { fp: `l:${target}:dangling`, kind: "symlink", watchableFile: false };
      throw new Error(`could not inspect symlink target ${entryPath}: ${errorCode(err)}`, { cause: err });
    }
  }
  if (lst.isFile()) {
    return {
      fp: `f:${String(lst.dev)}:${String(lst.ino)}:${String(lst.size)}:${String(lst.mtimeNs)}:${String(lst.ctimeNs)}`,
      kind: "file",
      watchableFile: true,
    };
  }
  return {
    fp: `o:${String(lst.dev)}:${String(lst.ino)}:${String(lst.ctimeNs)}`,
    kind: "other",
    watchableFile: false,
  };
}

function scanDarwinTree(root: string, recursive: boolean): DarwinTreeScan {
  const entries: Map<string, string> = new Map();
  const fileTargets: string[] = [];
  let rootSt: fs.BigIntStats;
  try { rootSt = fs.statSync(root, { bigint: true }); } catch (err) {
    throw new Error(`watched directory is unavailable: ${root}: ${errorCode(err)}`, { cause: err });
  }
  if (!rootSt.isDirectory()) throw new Error(`watched path is not a directory: ${root}`);
  entries.set("", `d:${String(rootSt.dev)}:${String(rootSt.ino)}:${rootSt.birthtimeNs !== 0n ? `b${String(rootSt.birthtimeNs)}` : `c${String(rootSt.ctimeNs)}`}`);

  const queue: string[] = [root];
  for (const dir of queue) {
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (dir !== root && isGone(err)) continue;
      throw new Error(`could not list ${dir}: ${errorCode(err)}`, { cause: err });
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of dirents) {
      const full = nodePath.join(dir, d.name);
      const rel = nodePath.relative(root, full);
      const inspected = darwinEntryFingerprint(full);
      if (inspected === null) continue;
      entries.set(rel, inspected.fp);
      if (inspected.watchableFile) fileTargets.push(full);
      if (recursive && inspected.kind === "directory") queue.push(full);
    }
  }
  return { entries, fileTargets };
}

/**
 * workspaces-mmgii: macOS tree watcher built from bounded per-file kqueue watches (fs.watch on regular files /
 * file-symlinks, never directories) plus an unref'd adaptive tree-stat reconciler.
 */
function darwinTreeWatch(
  root: string,
  recursive: boolean,
  onChange: (filename: string | null) => void,
  onError: (err: Error) => void,
): SourceTreeWatch {
  // Fail synchronously on initial arm if root cannot be listed (matches fs.watch(dir) contract).
  const initial = scanDarwinTree(root, recursive);
  let snapshot = initial.entries;
  const fileWatches: Map<string, { watcher: fs.FSWatcher; identity: string }> = new Map();
  let closed = false;
  let pollTimer: NodeJS.Timeout | undefined;

  const forget = (filePath: string) => {
    const held = fileWatches.get(filePath);
    if (!held) return;
    held.watcher.close();
    fileWatches.delete(filePath);
  };

  const armFile = (filePath: string) => {
    if (closed) return;
    const identity = darwinFileIdentity(filePath);
    const held = fileWatches.get(filePath);
    if (held && identity !== null && held.identity === identity) return;
    forget(filePath);
    if (identity === null) return;
    let w: fs.FSWatcher;
    try {
      w = fs.watch(filePath, { persistent: false }, () => {
        if (closed) return;
        const rel = nodePath.relative(root, filePath);
        try {
          const inspected = darwinEntryFingerprint(filePath);
          if (inspected === null) {
            forget(filePath);
            snapshot.delete(rel);
          } else {
            snapshot.set(rel, inspected.fp);
            if (inspected.watchableFile) armFile(filePath);
            else forget(filePath);
          }
        } catch (err) {
          forget(filePath);
          onError(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        onChange(rel);
      });
    } catch {
      // EMFILE/EACCES/gone: stat reconciler still tracks the path; never throw uncaught.
      return;
    }
    const entry = { watcher: w, identity };
    w.on("error", () => {
      w.close();
      if (fileWatches.get(filePath) === entry) fileWatches.delete(filePath);
      if (!closed) onChange(nodePath.relative(root, filePath));
    });
    fileWatches.set(filePath, entry);
  };

  const syncFileWatches = (targets: string[]) => {
    const desired = new Set(targets.slice(0, MAX_DARWIN_FILE_WATCHES));
    for (const watched of [...fileWatches.keys()]) {
      if (!desired.has(watched)) forget(watched);
    }
    for (const target of desired) armFile(target);
  };

  const pollOnce = () => {
    if (closed) return;
    const started = Date.now();
    let next: DarwinTreeScan;
    try {
      next = scanDarwinTree(root, recursive);
    } catch (err) {
      closed = true;
      for (const { watcher } of fileWatches.values()) watcher.close();
      fileWatches.clear();
      onError(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    const changed: string[] = [];
    for (const [rel, fp] of next.entries) {
      if (snapshot.get(rel) !== fp) changed.push(rel);
    }
    for (const rel of snapshot.keys()) {
      if (!next.entries.has(rel)) changed.push(rel);
    }
    snapshot = next.entries;
    syncFileWatches(next.fileTargets);
    for (const rel of changed) {
      if (closed) return;
      onChange(rel === "" ? null : rel);
    }
    const delay = Math.max(DARWIN_POLL_MIN_MS, Math.min(DARWIN_POLL_MAX_MS, (Date.now() - started) * 10));
    schedulePoll(delay);
  };

  const schedulePoll = (ms: number) => {
    if (closed) return;
    pollTimer = setTimeout(() => { pollTimer = undefined; pollOnce(); }, ms);
    pollTimer.unref();
  };

  syncFileWatches(initial.fileTargets);
  schedulePoll(DARWIN_POLL_MIN_MS);

  return {
    close: () => {
      closed = true;
      if (pollTimer) { clearTimeout(pollTimer); pollTimer = undefined; }
      for (const { watcher } of fileWatches.values()) watcher.close();
      fileWatches.clear();
      snapshot.clear();
    },
  };
}

/** `procSelf` is where this process's /proc entries are read; tests point it elsewhere to prove a failed read fails closed. */
export function nodeSourceTreeWatcher(platform: NodeJS.Platform = process.platform, procSelf = "/proc/self"): SourceTreeWatcher {
  return {
    proofFs: nodeProofFs,
    watch(dir, options, onChange, onError): SourceTreeWatch {
      if (platform === "linux" && options.recursive) return linuxTreeWatch(dir, onChange);
      if (platform === "darwin") return darwinTreeWatch(dir, options.recursive, onChange, onError);
      const watcher = fs.watch(dir, { recursive: options.recursive, persistent: false }, (_event, filename) => {
        onChange(filename === null ? null : filename.toString());
      });
      watcher.on("error", onError);
      return { close: () => watcher.close() };
    },
    unwatched(dir, recursive) {
      if (platform !== "linux") return null;
      const held = watchedKeys(procSelf);
      return watchedEntries(dir, recursive).filter((entry) => {
        const key = statKey(entry);
        // An entry gone since the listing (or a dangling symlink, which cannot be watched) is not a gap.
        return key !== null && !held.has(key);
      });
    },
  };
}
