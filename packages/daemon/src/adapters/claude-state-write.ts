import nodePath from "node:path";
import { CLAUDE_STATE_POLICY, type CredentialFilePolicy, type GuardedRewriteResult } from "../domain/credential-file.js";

// Onboarding, trust and Code Mode state share a guarded atomic read-modify-write. A state-file or named seat-home symlink is refused;
// the guarded rewrite re-reads under policy and replaces via a same-directory, fsynced temporary file.
//
// o9o.176 (verify-sec2 round 2): the outcome distinguishes a GUARD REFUSAL — a DETECTED symbolic link or a wrong-typed path
// (`refused: true`, carrying the path) — from any OTHER reason the write did not land: a mutation's own warning, a thrown read/write
// error, or a file system that cannot guard at all (`refused: false`). The caller decides what each means: the bootstrap turns a refusal
// into a delivery failure that aborts the launch (OpenRig must never launch a seat whose trust state would have been written through a
// link), and keeps the other reasons as today's non-fatal warning; the Code Mode writer treats both as a non-fatal warning (the launch
// may stop at the picker). The real adapter wires lstat and the guarded atomic rewrite.

export interface GuardedStateFs {
  mkdirp(path: string): void;
  /** What a path is WITHOUT following a link at its final component. Absent: the write is refused (fail closed). */
  lstat?(path: string): "file" | "directory" | "symlink" | "other" | null;
  /** Re-read and atomically replace under the credential policy. */
  rewriteGuarded?(path: string, policy: CredentialFilePolicy, mutate: (current: string | null) => string | null): GuardedRewriteResult;
}

/** A mutation of the parsed state: `changed` says whether it must be written; `warning` (if set) stops the write and is returned. */
export interface StateMutation { changed: boolean; warning?: string }

/** The result of one guarded write. `ok` means written or a no-op. Otherwise: `refused` true is a DETECTED guard refusal (a symbolic link
 *  or a wrong-typed path) and carries the refused path, so the bootstrap can fail the launch naming the file; `refused` false is any other
 *  reason (a mutation warning, a thrown error, or a file system that cannot guard), which stays a non-fatal warning. `message` is the text. */
export type GuardedStateOutcome =
  | { ok: true }
  | { ok: false; refused: true; path: string; message: string }
  | { ok: false; refused: false; message: string };

export interface GuardedStateWrite {
  /** What was not written, named in the warning (e.g. "Code Mode's one-time answer", "the Claude onboarding and trust state"). */
  subject: string;
  /** Leads every warning this write returns (e.g. "code_mode: "); defaults to empty. */
  prefix?: string;
  /** Directories that must not be symbolic links (a seat's own Claude home). The file itself is always link-checked. */
  guardDirs?: readonly string[];
  /** Runs on the parsed state (or {} when the file is absent); mutate it in place and report whether it changed. */
  mutate(state: Record<string, unknown>): StateMutation;
}

/** Write `statePath` under the one rule above. Returns a structured outcome (see GuardedStateOutcome); never throws. */
export function writeGuardedClaudeState(fs: GuardedStateFs, statePath: string, opts: GuardedStateWrite): GuardedStateOutcome {
  const prefix = opts.prefix ?? "";
  const lstat = fs.lstat?.bind(fs);
  const rewriteGuarded = fs.rewriteGuarded?.bind(fs);
  if (!lstat || !rewriteGuarded) {
    // A file system that cannot guard writes NOTHING (fail closed, nothing unsafe is written), but it is NOT a detected guard refusal:
    // the real adapter wires these primitives, so this only reaches test doubles, and it stays a non-fatal warning as
    // before. Only an actually-detected link or wrong-typed path aborts the launch.
    return { ok: false, refused: false, message: `${prefix}${statePath} was not written: this file system cannot check paths and perform a guarded atomic rewrite` };
  }
  try {
    const targets: readonly (readonly [string, "directory" | "file"])[] = [
      ...(opts.guardDirs ?? []).map((dir) => [dir, "directory"] as const),
      [statePath, "file"] as const,
    ];
    for (const [path, wanted] of targets) {
      const kind = lstat(path);
      if (kind === "symlink") return { ok: false, refused: true, path, message: `${prefix}${path} is a symbolic link, so ${opts.subject} was not written; OpenRig never writes through a link` };
      if (kind !== null && kind !== wanted) return { ok: false, refused: true, path, message: `${prefix}${path} is not a ${wanted}, so ${opts.subject} was not written` };
    }
    let warning: string | undefined;
    const written = rewriteGuarded(statePath, CLAUDE_STATE_POLICY, (current) => {
      const parsed: unknown = current === null ? {} : JSON.parse(current);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error(`${statePath} must be a JSON object`);
      }
      const state = parsed as Record<string, unknown>;
      const result = opts.mutate(state);
      if (result.warning) { warning = result.warning; return null; }
      if (!result.changed) return null;
      fs.mkdirp(nodePath.dirname(statePath));
      return JSON.stringify(state, null, 2);
    });
    if (warning !== undefined) return { ok: false, refused: false, message: warning };
    if (!written.ok) {
      const refused = written.problem === "symlink" || written.problem === "not_regular_file" || written.problem === "hard_linked" || written.problem === "swapped_during_write";
      return refused ? { ok: false, refused: true, path: statePath, message: `${prefix}${written.message}` } : { ok: false, refused: false, message: `${prefix}${written.message}` };
    }
    return { ok: true };
  } catch (err) {
    // A read/mutate/write that threw (e.g. unmergeable existing state) is NOT a guard refusal: the launch keeps going with a warning.
    return { ok: false, refused: false, message: `${prefix}${statePath} was not written: ${(err as Error).message}` };
  }
}
