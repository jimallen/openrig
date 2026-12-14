// The generic path-trust rule: whether a file OpenRig acts on could have been written or swapped by someone other than this user
// (workspaces-43k2.18 moved it here from provider/codex/codex-mcp-servers.ts, where it was born for MCP server binaries; the skill
// catalog and the bundle read paths judge with it too, so it belongs to no single context). Pure: reads only through PathJudgeIo.
import nodePath from "node:path";
import type { GuardedReadOps } from "./credential-file.js";
import type { ReadResult } from "./files/ports.js";

/** The file-system reads the trust judgement makes; injectable so a test can present a foreign owner. */
/** What the path judgement reads from a file's status: the owner, the mode bits, the identity (device and inode), the link count and the kind.
 *  The node adapter's fs.Stats satisfies it; the domain names the shape and imports no node:fs. */
export interface PathStat {
  uid: number;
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
 * The owner and mode half of untrustedPathProblem, on its own (workspaces-n31: a skill catalog root lives in a git work tree by design,
 * so the location rule does not apply to it, while this half does). Every component of the written chain (lstat) and of the resolved
 * chain (stat), up to `/`, must be owned by this user or root, and no component that is not a link may be writable by group or others.
 * Null when protected (or when the user is unknown, as untrustedPathProblem has always done); otherwise the reason and the rule.
 */
export function unprotectedChainProblem(
  file: string, what: string, written: string, real: string, io: PathJudgeIo,
): { kind: "untrusted"; why: string; rule: UntrustedRule } | null {
  const uid = io.uid();
  if (uid !== undefined) {
    for (const [chain, read] of [[written, (p: string) => io.lstat(p)], [real, (p: string) => io.stat(p)]] as const) {
      let p = chain;
      for (;;) {
        let st: PathStat;
        try { st = read(p); } catch { return { kind: "untrusted", why: `${what} ${file}: ${p} cannot be inspected`, rule: "inspect" }; }
        if (st.uid !== uid && st.uid !== 0) return { kind: "untrusted", why: `${what} ${file} is not protected: ${p} is owned by uid ${String(st.uid)}, not by you or root`, rule: "owner" };
        if (!st.isSymbolicLink() && (st.mode & 0o022) !== 0) return { kind: "untrusted", why: `${what} ${file} is not protected: ${p} is writable by group or others`, rule: "mode" };
        const up = nodePath.dirname(p);
        if (up === p) break;
        p = up;
      }
    }
  }
  return null;
}
