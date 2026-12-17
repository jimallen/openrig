import fs from "node:fs";
import nodePath from "node:path";
import type {
  ClaudeConversationFileCheck,
  ClaudeConversationProbeTarget,
  ResumeMetadataFiles,
} from "../domain/resume-metadata-refresher.js";

/** Empirically measured absolute POSIX cwd character set on Claude Code 2.1.351 (workspaces-nh8w):
 *    /tmp/nh-JGFn8I/work -> -tmp-nh-JGFn8I-work
 *    /tmp/nh-ymEzK4/work -> -tmp-nh-ymEzK4-work
 *    /tmp/nh-slug-UNRyoV/Work/.workspaces/my_dir@rig.09 -> -tmp-nh-slug-UNRyoV-Work--workspaces-my-dir-rig-09
 *  Unmeasured character classes (spaces, non-ASCII, relative paths, etc.) return null so the refresher
 *  fails closed as `inconclusive` ("cannot tell") rather than guessing an unverified path. */
const MEASURED_CLAUDE_CWD_PATTERN = /^\/[A-Za-z0-9/._@-]*$/;

const NONBLOCK_NOFOLLOW_RDONLY =
  fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW;

function errnoCode(err: unknown): string {
  if (typeof err === "object" && err !== null && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return "";
}

function errorReason(err: unknown): string {
  const code = errnoCode(err);
  if (code.length > 0) return code;
  return err instanceof Error ? err.message : String(err);
}

/** Claude Code's project directory slug under `<CLAUDE_CONFIG_DIR>/projects/<slug>/`.
 *  Returns `null` when `cwd` falls outside the empirically measured absolute POSIX character set
 *  (`/`, ASCII letters/digits, `.`, `_`, `@`, `-`). */
export function claudeProjectSlug(cwd: string): string | null {
  if (!MEASURED_CLAUDE_CWD_PATTERN.test(cwd)) {
    return null;
  }
  const normalized = nodePath.posix.normalize(cwd);
  const trimmed = normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
  return trimmed.replace(/[^a-zA-Z0-9]/g, "-");
}

/** Full read-only path to a Claude conversation transcript for `(configDir, cwd, resumeToken)`.
 *  Resolves a relative `configDir` against `cwd` and returns `null` when `cwd` falls outside the
 *  measured slug character set. */
export function claudeConversationFilePath(configDir: string, cwd: string, resumeToken: string): string | null {
  const slug = claudeProjectSlug(cwd);
  if (slug === null) {
    return null;
  }
  const resolvedConfigDir = nodePath.resolve(cwd, configDir);
  return nodePath.join(resolvedConfigDir, "projects", slug, `${resumeToken}.jsonl`);
}

/** Production read-only filesystem adapter for ResumeMetadataRefresher (PID-keyed shutdown
 *  session records and Claude conversation JSONL files). Never creates, writes, or modifies files,
 *  and never blocks on FIFOs or special files. */
export const nodeResumeMetadataFiles: ResumeMetadataFiles = {
  readBoundedSessionFile(file: string, minMtimeMs: number, maxBytes: number): string | undefined {
    const fd = fs.openSync(file, "r");
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > maxBytes || stat.mtimeMs < minMtimeMs) return undefined;
      return fs.readFileSync(fd, "utf8");
    } finally {
      fs.closeSync(fd);
    }
  },

  inspectClaudeConversation(target: ClaudeConversationProbeTarget, maxHeadBytes: number): ClaudeConversationFileCheck {
    const file = claudeConversationFilePath(target.configDir, target.cwd, target.resumeToken);
    if (file === null) {
      return { kind: "unreadable", reason: "unmeasured_cwd_charset" };
    }
    // F2 (workspaces-nh8w): classify before opening so a FIFO, socket, device, directory, or symlink
    // can never block or be followed, then open with O_RDONLY | O_NONBLOCK | O_NOFOLLOW and re-verify
    // with fstatSync(fd) to close any TOCTOU swap race between lstatSync and openSync.
    let preStat: fs.Stats;
    try {
      preStat = fs.lstatSync(file);
    } catch (err) {
      const code = errnoCode(err);
      if (code === "ENOENT" || code === "ENOTDIR") {
        return { kind: "absent" };
      }
      return { kind: "unreadable", reason: errorReason(err) };
    }
    if (!preStat.isFile()) {
      return { kind: "unreadable", reason: "not_a_regular_file" };
    }
    let fd: number;
    try {
      fd = fs.openSync(file, NONBLOCK_NOFOLLOW_RDONLY);
    } catch (err) {
      const code = errnoCode(err);
      if (code === "ENOENT" || code === "ENOTDIR") {
        return { kind: "absent" };
      }
      return { kind: "unreadable", reason: errorReason(err) };
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        return { kind: "unreadable", reason: "not_a_regular_file" };
      }
      if (stat.size === 0) {
        return { kind: "present", sizeBytes: 0, head: "" };
      }
      const toRead = Math.min(stat.size, Math.max(0, maxHeadBytes));
      const buffer = Buffer.alloc(toRead);
      const bytesRead = fs.readSync(fd, buffer, 0, toRead, 0);
      return {
        kind: "present",
        sizeBytes: stat.size,
        head: buffer.subarray(0, bytesRead).toString("utf8"),
      };
    } catch (err) {
      return { kind: "unreadable", reason: errorReason(err) };
    } finally {
      fs.closeSync(fd);
    }
  },
};
