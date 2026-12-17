// The generic path-trust rule: whether a file OpenRig acts on could have been written or swapped by someone other than this user
// (workspaces-43k2.18 moved it here from provider/codex/codex-mcp-servers.ts, where it was born for MCP server binaries; the skill
// catalog and the bundle read paths judge with it too, so it belongs to no single context). Pure: reads only through PathJudgeIo.
import nodePath from "node:path";
import type { GuardedReadOps } from "./credential-file.js";
import type { ReadResult } from "./files/ports.js";
import type { HostPlatform } from "./host-environment.js";

/** The file-system reads the trust judgement makes; injectable so a test can present a foreign owner. */
/** What the path judgement reads from a file's status: the owner, the mode bits, the identity (device and inode), the link count and the kind.
 *  The node adapter's fs.Stats satisfies it; the domain names the shape and imports no node:fs. */
export interface PathStat {
  uid: number;
  /** Group owner of the entry. Optional for test fakes; absent fails closed (never matches admin gid 80). */
  gid?: number;
  mode: number;
  dev: number;
  ino: number;
  nlink: number;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface PathJudgeIo {
  lstat(p: string): PathStat;
  stat(p: string): PathStat;
  realpath(p: string): string;
  /** Where a path leads (links followed), or why it leads nowhere: nothing there (`absent`), or a refusal with its code. */
  resolve(p: string): ReadResult<string>;
  uid(): number | undefined;
  /** Host OS platform, supplied by the adapter. Absent fails closed (never activates darwin-only Homebrew exemptions). */
  platform?: () => HostPlatform;
  /** Directories a sandboxed Codex seat may write (its writable roots besides its cwd). */
  tempRoots(): string[];
  /** Whether a path exists (links followed). */
  exists(p: string): boolean;
  /** Whether the current user may execute the file (X_OK). */
  isExecutable(p: string): boolean;
  /** The bytes of a file (links followed). */
  readBytes(p: string): Buffer;
  /** The guarded read (one descriptor, no symlink at the name, regular file, one link, size cap) a seat's spec is read through. */
  guardedRead: GuardedReadOps;
}

/** Which trust rule an untrusted path broke. */
export type UntrustedRule = "location" | "owner" | "mode" | "inspect";

/**
 * workspaces-zaev5: fixed macOS Homebrew prefix root (never read from env or caller input).
 * Apple Silicon installs Homebrew at `/opt/homebrew` (a git work tree with 0775 admin-group dirs).
 * Intel macOS Homebrew (`/usr/local/Homebrew` + `/usr/local/Cellar`) is intentionally excluded so it fails closed
 * rather than claiming untested Intel support.
 */
export const DARWIN_HOMEBREW_PREFIXES = ["/opt/homebrew"] as const;
/** macOS `admin` group (sudo-capable, root-equivalent on Darwin). */
export const DARWIN_ADMIN_GID = 80;

const VERIFIED_HOMEBREW_BRAND: unique symbol = Symbol("VerifiedDarwinHomebrewRoots");

/**
 * Opaque branded set of verified macOS Homebrew root identities (`dev:ino`), minted exclusively by
 * `verifiedDarwinHomebrewRootIds(io)` so callers cannot forge arbitrary prefixes or activate Rule B1 on Linux.
 */
export interface VerifiedDarwinHomebrewRoots {
  readonly [VERIFIED_HOMEBREW_BRAND]: true;
  readonly ids: ReadonlySet<string>;
}

const EMPTY_HOMEBREW_ROOTS: VerifiedDarwinHomebrewRoots = {
  [VERIFIED_HOMEBREW_BRAND]: true,
  ids: new Set<string>(),
};

/**
 * Single-pass link-free directory check: walks `p` and every ancestor up to `/` via `io.lstat`,
 * returning the leaf `PathStat` iff `p` is a directory and NO component on the chain is a symlink; null otherwise.
 */
function linkFreeDirectoryStat(p: string, io: PathJudgeIo): PathStat | null {
  let cur = nodePath.resolve(p);
  let leafSt: PathStat | null = null;
  for (;;) {
    let st: PathStat;
    try { st = io.lstat(cur); } catch { return null; }
    if (st.isSymbolicLink()) return null;
    if (leafSt === null) {
      if (!st.isDirectory()) return null;
      leafSt = st;
    }
    const up = nodePath.dirname(cur);
    if (up === cur) return leafSt;
    cur = up;
  }
}

/**
 * Single-pass link-free directory identity: returns `dev:ino` of `p` iff `p` is a directory and NO component
 * on its chain up to `/` is a symlink; null otherwise.
 */
export function linkFreeDirectoryIdentity(p: string, io: PathJudgeIo): string | null {
  const st = linkFreeDirectoryStat(p, io);
  return st === null ? null : `${String(st.dev)}:${String(st.ino)}`;
}

/**
 * Identities (`dev:ino`, unfollowed) of the fixed macOS Homebrew prefix roots that exist as protected, link-free
 * directories on this host (owned by this user or root, mode not group/world-writable).
 * Always empty on non-darwin hosts (unreachable on Linux).
 */
export function verifiedDarwinHomebrewRootIds(io: PathJudgeIo): VerifiedDarwinHomebrewRoots {
  if (io.platform?.() !== "darwin") return EMPTY_HOMEBREW_ROOTS;
  const uid = io.uid();
  const ids: Set<string> = new Set();
  for (const prefix of DARWIN_HOMEBREW_PREFIXES) {
    const st = linkFreeDirectoryStat(prefix, io);
    if (st === null) continue;
    if (uid !== undefined) {
      if (st.uid !== uid && st.uid !== 0) continue;
      if ((st.mode & 0o022) !== 0) continue;
    }
    ids.add(`${String(st.dev)}:${String(st.ino)}`);
  }
  return ids.size === 0 ? EMPTY_HOMEBREW_ROOTS : { [VERIFIED_HOMEBREW_BRAND]: true, ids };
}

/**
 * True iff `component` itself is not a symlink (`io.lstat`) and lies strictly inside (is a proper descendant of)
 * a verified link-free macOS Homebrew prefix root, with no symlink between `component` and that prefix.
 * Always uses `io.lstat` (even when invoked during the `real` chain walk) so a symlink introduced by TOCTOU or a
 * direct caller cannot escape the prefix check.
 */
function isStrictlyInsideVerifiedHomebrew(
  component: string,
  homebrewRoots: VerifiedDarwinHomebrewRoots,
  io: PathJudgeIo,
): boolean {
  if (homebrewRoots.ids.size === 0) return false;
  const resolvedComponent = nodePath.resolve(component);
  let leafSt: PathStat;
  try { leafSt = io.lstat(resolvedComponent); } catch { return false; }
  if (leafSt.isSymbolicLink()) return false;
  let anc = nodePath.dirname(resolvedComponent);
  if (anc === resolvedComponent) return false;
  for (;;) {
    let st: PathStat;
    try { st = io.lstat(anc); } catch { return false; }
    if (st.isSymbolicLink()) return false;
    const id = `${String(st.dev)}:${String(st.ino)}`;
    if (homebrewRoots.ids.has(id) && linkFreeDirectoryIdentity(anc, io) === id) return true;
    const up = nodePath.dirname(anc);
    if (up === anc) return false;
    anc = up;
  }
}

/**
 * The owner and mode half of untrustedPathProblem, on its own (workspaces-n31: a skill catalog root lives in a git work tree by design,
 * so the location rule does not apply to it, while this half does). Every component of the written chain (lstat) and of the resolved
 * chain (stat), up to `/`, must be owned by this user or root, and no component that is not a link may be writable by group or others.
 * workspaces-zaev5 (Rule B1): when branded `darwinHomebrewRoots` is passed (MCP server binaries on darwin only), components strictly inside
 * a verified Homebrew prefix root owned by this user or root with group `admin` (gid 80) and not world-writable (`o+w`) are accepted.
 * Null when protected (or when the user is unknown, as untrustedPathProblem has always done); otherwise the reason and the rule.
 */
export function unprotectedChainProblem(
  file: string,
  what: string,
  written: string,
  real: string,
  io: PathJudgeIo,
  opts?: { darwinHomebrewRoots?: VerifiedDarwinHomebrewRoots },
): { kind: "untrusted"; why: string; rule: UntrustedRule } | null {
  const uid = io.uid();
  const homebrewRoots = io.platform?.() === "darwin" ? opts?.darwinHomebrewRoots : undefined;
  if (uid !== undefined) {
    for (const [chain, read] of [[written, (p: string) => io.lstat(p)], [real, (p: string) => io.stat(p)]] as const) {
      let p = chain;
      for (;;) {
        let st: PathStat;
        try { st = read(p); } catch { return { kind: "untrusted", why: `${what} ${file}: ${p} cannot be inspected`, rule: "inspect" }; }
        if (st.uid !== uid && st.uid !== 0) return { kind: "untrusted", why: `${what} ${file} is not protected: ${p} is owned by uid ${String(st.uid)}, not by you or root`, rule: "owner" };
        if (!st.isSymbolicLink() && (st.mode & 0o022) !== 0) {
          const darwinHomebrewAdminComponent =
            homebrewRoots !== undefined
            && homebrewRoots.ids.size > 0
            && (st.mode & 0o002) === 0
            && st.gid === DARWIN_ADMIN_GID
            && isStrictlyInsideVerifiedHomebrew(p, homebrewRoots, io);
          if (!darwinHomebrewAdminComponent) {
            return { kind: "untrusted", why: `${what} ${file} is not protected: ${p} is writable by group or others`, rule: "mode" };
          }
        }
        const up = nodePath.dirname(p);
        if (up === p) break;
        p = up;
      }
    }
  }
  return null;
}
