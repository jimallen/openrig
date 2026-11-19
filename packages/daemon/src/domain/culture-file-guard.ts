// workspaces-yx6 unit 1a: node:fs stays here only for the node-bound wrappers (checkGuardedFile and the culture readers) that domain
// callers not yet handed a GuardedReadOps still use; unit 1b hands them one and removes this import (hexagonal-baseline.txt).
import nodeFs from "node:fs";
import nodePath from "node:path";
import { runningShippedSpecsRoot } from "./builtin-startup-files.js";
import { guardedReadOpsFrom, type GuardedReadOps } from "./credential-file.js";
import { confineShippedCulture, isShippedCulture, shippedCultureReadProblem, type CulturePathIo } from "./culture-file-ref.js";

/**
 * TRUST BOUNDARY (read this before changing anything here).
 *
 * The caller of the daemon API (`rig add --culture`, MCP `rig_add` cultureFile, a rig spec's culture_file)
 * is TRUSTED: whoever can reach the daemon can already start a seat in any folder, so a folder allowlist
 * cannot be the security boundary and there is none. These checks guard against ACCIDENTS and SWAPS, not a
 * hostile caller: a culture file that is a directory, a FIFO or a device, a runaway file, a file replaced by
 * a symlink or another file between the check and the read, or a hard link that aliases some other file.
 * They do not stop a caller from naming a readable regular file such as ~/.ssh/id_rsa.
 *
 * A culture file's content is injected into every seat's startup context. It must be, after realpath
 * (symlinks followed), a regular file with a single link, at most CULTURE_FILE_MAX_BYTES, read through ONE
 * descriptor. The same reader runs again at delivery (every adapter, fresh start and restore), so a FIFO or
 * an oversize file swapped in after `rig add` is refused there instead of hanging the daemon.
 *
 * Every read of the persisted culture path goes through this reader (census by grep of `absolutePath`,
 * `resolved_files_json`, `resolvedStartupFiles`, `GuidanceItem`/`sourcePath` and `readFile` over daemon/src):
 * the four adapters, the seat-lifecycle reload (keeps the flag), restore-guidance (item flag), the startup
 * orchestrator (auto classification, first send_text file) and the instantiator's plan-time auto hint. The
 * other consumers only stat/exist-check the path. RESIDUAL: a CONTENT swap of a regular, single-link,
 * under-cap file between two reads still goes through (the later read re-checks, so only changed text the
 * trusted caller could have named anyway). A legacy node persisted before the `guardedRead` flag keeps its
 * old plain reads until it is re-added. Other startup files (skills, agent files) are not guarded.
 *
 * Cap: the largest culture file in real use, measured 2026-10-14, is 19,385 bytes (the jims-team release
 * CULTURE.md); the next is 17,053. 256 KiB is ~13x the largest and far below any credential bundle or log.
 */
export const CULTURE_FILE_MAX_BYTES = 256 * 1024;

export type GuardedFileCheck =
  | { ok: true; realPath: string; bytes: number; content: string; raw: Buffer; /** Permission bits of the descriptor that was read (st_mode & 0o777). */ mode: number }
  | { ok: false; reason: "not_found" | "not_regular_file" | "hard_linked" | "too_large" | "unreadable" | "changed"; message: string };
export type CultureFileCheck = GuardedFileCheck;

/** What differs between the files this reader guards: only the words in a refusal and the size cap. */
export interface GuardedFileKind {
  /** "culture file", "persona file": the noun every refusal message starts with. */
  label: string;
  maxBytes: number;
  /** Appended to the not-found refusal. */
  notFoundHint: string;
  /** Appended to the not-a-regular-file refusal. */
  notRegularHint: string;
  /** "a culture file": completes "..., so X must have exactly one" and "over the N-byte limit for X". */
  article: string;
  /** A read-only parse may accept a file with more than one hard link (a `cp -al` or pnpm-style tree). Default: refused. */
  allowHardLinks?: boolean;
}

export const CULTURE_FILE_KIND: GuardedFileKind = {
  label: "culture file",
  maxBytes: CULTURE_FILE_MAX_BYTES,
  notFoundHint: "pass a path relative to the rig root (--rig-root) or an absolute path",
  notRegularHint: "pass the path of the rig's culture file",
  article: "a culture file",
};

/**
 * Spec-sized cap for the library scans (spec-library-service, plugin-discovery agent.yaml walk). The largest
 * rig/agent/workflow spec tracked in this repo, measured 2026-10-26 at 18f46db6, is 7,073 bytes. 256 KiB is
 * ~37x that and far below any credential bundle or log. A scan skips (and logs) a file the guard refuses.
 */
export const SPEC_FILE_MAX_BYTES = 256 * 1024;

export const SPEC_FILE_KIND: GuardedFileKind = {
  label: "spec file",
  maxBytes: SPEC_FILE_MAX_BYTES,
  notFoundHint: "it vanished during the scan",
  notRegularHint: "a spec must be a plain file",
  article: "a spec file",
};

/**
 * OF-111: the plugin scan's JSON files (a plugin manifest and the hooks registry it names) live inside scanned plugin
 * roots, so the same accidents apply (a FIFO, a runaway file, a hard link that aliases another file). Spec-sized cap.
 */
export const PLUGIN_JSON_KIND: GuardedFileKind = {
  label: "plugin file",
  maxBytes: SPEC_FILE_MAX_BYTES,
  notFoundHint: "it vanished during the scan",
  notRegularHint: "a plugin manifest or hooks registry must be a plain file",
  article: "a plugin file",
  // Plugins are installed with `cp -al` and pnpm-style layouts; the files are only parsed here (the openrig-lab migration
  // rewrites by temp file and rename, which never writes through a link). Regular file, size cap and one descriptor still apply.
  allowHardLinks: true,
};

/** The guarded read's file operations over node:fs, for the node-bound wrappers below that the domain callers not yet handed a
 *  reader still use (workspaces-yx6 unit 1a; unit 1b hands every caller the reader and removes these). */
const NODE_GUARDED_READ_OPS: GuardedReadOps = guardedReadOpsFrom(nodeFs);

/** {@link checkGuardedFileWith} over node:fs. Kept for the domain callers that are not yet handed a GuardedReadOps (workspaces-yx6
 *  unit 1b); a caller that has one (the vendored and persona guards' ports, an adapter) calls checkGuardedFileWith. */
export function checkGuardedFile(
  kind: GuardedFileKind,
  requested: string,
  resolvedPath: string,
  hooks?: { beforeOpen?: () => void; afterRead?: () => void },
): GuardedFileCheck {
  return checkGuardedFileWith(NODE_GUARDED_READ_OPS, kind, requested, resolvedPath, hooks);
}

/**
 * Check and read one guarded file, through `ops` (the shared guarded file reader; workspaces-yx6). Order: realpath (follows every
 * symlink) -> open the RESOLVED path once with O_NOFOLLOW|O_NONBLOCK (a symlink swapped in at the leaf fails; a FIFO swapped in
 * opens instead of hanging) -> fstat that descriptor (regular file, one link, size) -> read from that same descriptor, never past
 * the cap -> re-resolve the path and require the same file (device+inode) at the same real path, which catches a parent directory
 * swapped for a symlink during the window.
 * `requested` is only for messages. Nothing here creates anything: a refusal is a pure return.
 */
export function checkGuardedFileWith(
  ops: GuardedReadOps,
  kind: GuardedFileKind,
  requested: string,
  resolvedPath: string,
  /** Test seams only: run exactly in the race windows (before the open / after the read) so the swap
   *  defences can be exercised deterministically. Production callers pass nothing. */
  hooks?: { beforeOpen?: () => void; afterRead?: () => void },
): GuardedFileCheck {
  const { label, maxBytes } = kind;
  let realPath: string;
  try { realPath = ops.realpath(resolvedPath); } catch {
    return { ok: false, reason: "not_found", message: `${label} "${requested}" not found (looked at ${resolvedPath}); ${kind.notFoundHint}` };
  }
  let fd: number | undefined;
  try {
    hooks?.beforeOpen?.();
    try { fd = ops.openNoFollow(realPath); } catch {
      return { ok: false, reason: "unreadable", message: `${label} "${requested}" (${realPath}) is not readable by the daemon (it could not be opened; a symlink swapped in at the last moment is refused too); fix its permissions or pass another path` };
    }
    const st = ops.fstat(fd);
    if (!st.isFile) {
      return { ok: false, reason: "not_regular_file", message: `${label} "${requested}" (${realPath}) is not a regular file (a directory, pipe, device or socket); ${kind.notRegularHint}` };
    }
    if (st.nlink > 1 && !kind.allowHardLinks) {
      return { ok: false, reason: "hard_linked", message: `${label} "${requested}" (${realPath}) has ${st.nlink} hard links; a hard link can alias a file from somewhere else, so ${kind.article} must have exactly one` };
    }
    if (st.size > maxBytes) {
      return { ok: false, reason: "too_large", message: `${label} "${requested}" (${realPath}) is ${st.size} bytes, over the ${maxBytes}-byte limit for ${kind.article}` };
    }
    const buf = Buffer.alloc(maxBytes + 1);
    let n = 0;
    for (;;) {
      const got = ops.read(fd, buf, n, buf.length - n);
      if (got === 0) break;
      n += got;
      if (n > maxBytes) {
        return { ok: false, reason: "too_large", message: `${label} "${requested}" (${realPath}) grew past the ${maxBytes}-byte limit while being read` };
      }
    }
    hooks?.afterRead?.();
    let same = false;
    try { const again = ops.realpath(resolvedPath); const l = ops.pathIdentity(again); same = again === realPath && l.ino === st.ino && l.dev === st.dev; } catch { same = false; }
    if (!same) {
      return { ok: false, reason: "changed", message: `${label} "${requested}" changed while it was being checked (${realPath}); refusing, retry once the file is stable` };
    }
    // `raw` is the exact guarded bytes, for a caller that copies the file verbatim (bundle create) and must
    // not round-trip them through a UTF-8 string.
    // Buffer.from(view) copies, but a small Buffer may still be a slice of Node's shared buffer pool: use `raw` as a
    // Buffer (length, equals, write it out), never through `raw.buffer`, which is the whole pool.
    const raw = Buffer.from(buf.subarray(0, n));
    return { ok: true, realPath, bytes: n, content: raw.toString("utf-8"), raw, mode: st.mode & 0o777 };
  } finally {
    if (fd !== undefined) ops.close(fd);
  }
}

/** The culture-file flavour of {@link checkGuardedFile}: same reader, culture wording and cap. */
export function checkCultureFile(
  requested: string,
  resolvedPath: string,
  hooks?: { beforeOpen?: () => void; afterRead?: () => void },
): CultureFileCheck {
  return checkGuardedFile(CULTURE_FILE_KIND, requested, resolvedPath, hooks);
}

/**
 * The path to persist for a culture file: the RESOLVED real path, so a later symlink retarget cannot change
 * what delivery and restore read. An unresolvable path is returned lexically resolved; the delivery-time
 * guard then refuses it as not found.
 */
export function persistedCulturePath(resolvedPath: string): string {
  try { return nodeFs.realpathSync(resolvedPath); } catch { return nodePath.resolve(resolvedPath); }
}

/** The filesystem's side of the CulturePathIo port (culture-file-ref.ts). */
const FS_PATH_IO: CulturePathIo = { realpath: (p) => nodeFs.realpathSync(p) };

/** Where a culture_file points, and how it is recorded as a startup file. */
export type CultureFileTarget =
  | { ok: true; absolutePath: string; ownerRoot: string; shipped: boolean }
  | { ok: false; message: string };

/**
 * Where a rig's culture_file points (workspaces-o9o.52).
 * - `shipped:<relative>`: a file in the RUNNING install's specs folder (runningShippedSpecsRoot: the daemon module's own location, never
 *   caller input), confined and recorded as typed by confineShippedCulture (culture-file-ref.ts), through the CulturePathIo port.
 * - anything else: relative to the rig root (or absolute, for `rig add --culture`), recorded by its real path, as before.
 * Existence and the file itself are judged later by the guarded reader, at add and at every delivery (readGuardedStartupFile re-checks a
 * shipped: file's confinement on the real path it reads).
 */
export function resolveCultureFile(cultureFile: string, rigRoot: string, specsRoot: string = runningShippedSpecsRoot(), io: CulturePathIo = FS_PATH_IO): CultureFileTarget {
  if (!isShippedCulture(cultureFile)) {
    return { ok: true, absolutePath: persistedCulturePath(nodePath.resolve(rigRoot, cultureFile)), ownerRoot: rigRoot, shipped: false };
  }
  const target = confineShippedCulture(cultureFile, specsRoot, io);
  return target.ok ? { ...target, shipped: true } : target;
}

/**
 * The ONE reader every adapter (claude-code, codex, pi, stub) uses for a startup file flagged
 * `guardedRead` (the rig culture overlay): fresh start and restore alike. Throws with the refusal message,
 * which each adapter already records as a failed startup file (a required file then fails the delivery).
 */
export function readGuardedStartupFile(file: { path: string; absolutePath: string }, specsRoot: string = runningShippedSpecsRoot(), io: CulturePathIo = FS_PATH_IO): string {
  const checked = checkCultureFile(file.path, file.absolutePath);
  if (!checked.ok) throw new Error(checked.message);
  // workspaces-o9o.52 (verify-sec review): a shipped: culture is confined again at EVERY delivery, on the real path of the file this read
  // opened, so a link retargeted out of the install's specs folder after `rig add` / `rig up` is refused, never read.
  if (isShippedCulture(file.path)) {
    const problem = shippedCultureReadProblem(file.path, checked.realPath, specsRoot, io);
    if (problem) throw new Error(problem);
  }
  return checked.content;
}
