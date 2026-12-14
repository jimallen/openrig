// Node adapter for local Slack evidence attachments.
import fs from "node:fs";
import path from "node:path";
import { LOCAL_ATTACHMENT_MAX_BYTES, type LocalAttachment } from "../domain/gateway/slack/slack-delivery.js";
import { FilePathSafetyError, isProtectedPaths, refuseProtected, type ProtectedPathsInput } from "../domain/files/path-safety.js";

const LOCAL_IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const LOCAL_ATTACHMENT_EXT = new Set([...LOCAL_IMAGE_EXT, ".mp4", ".webm", ".mov", ".pdf"]);

/** Default local-attachment reader: an absolute path with an attachment extension, a regular file
 *  of at most LOCAL_ATTACHMENT_MAX_BYTES, readable — else null (not an attachment), or { skipped }
 *  when it is an attachment that can't be sent (too large, missing, unreadable), so the miss is
 *  logged rather than silent. */
export function defaultReadLocalImage(refPath: string, protectedInput: ProtectedPathsInput): LocalAttachment | null {
  if (!path.isAbsolute(refPath)) return null;
  if (!LOCAL_ATTACHMENT_EXT.has(path.extname(refPath).toLowerCase())) return null;
  let fd: number | null = null;
  try {
    // Judge the real path, then lstat and open it without following a final symlink. Compare the descriptor's
    // identity, link count and protected-file identities before reading it. A concurrent parent swap between
    // the judgement and lstat remains outside this surface's threat line (workspaces-tagr R1).
    const resolved = fs.realpathSync.native(refPath);
    const protectedPaths = isProtectedPaths(protectedInput) ? protectedInput : protectedInput.current();
    const resolution = { realPath: (candidate: string): string | undefined => {
      try { return fs.realpathSync.native(candidate); } catch { return undefined; }
    } };
    refuseProtected(resolution, protectedPaths, resolved, "attachment", refPath, {});
    const before = fs.lstatSync(resolved, { bigint: true });
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    const st = fs.fstatSync(fd, { bigint: true });
    if (st.dev !== before.dev || st.ino !== before.ino) return { skipped: "attachment changed" };
    if (!st.isFile()) return { skipped: "not a regular file" };
    if (st.nlink > 1n) return { skipped: "multiple links" };
    for (const protectedFile of protectedPaths.files) {
      try {
        const protectedStat = fs.statSync(protectedFile, { bigint: true });
        if (st.dev === protectedStat.dev && st.ino === protectedStat.ino) return { skipped: "protected path" };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (st.size > BigInt(LOCAL_ATTACHMENT_MAX_BYTES)) {
      return { skipped: `${String(st.size)} bytes is over the ${String(LOCAL_ATTACHMENT_MAX_BYTES)}-byte attachment cap` };
    }
    const bytes = new Uint8Array(Number(st.size));
    let read = 0;
    while (read < bytes.length) {
      const n = fs.readSync(fd, bytes, read, bytes.length - read, read);
      if (n === 0) break;
      read += n;
    }
    return { bytes: read === bytes.length ? bytes : bytes.subarray(0, read), filename: path.basename(refPath) };
  } catch (e) {
    if (e instanceof FilePathSafetyError && e.code === "path_protected") return { skipped: "protected path" };
    return { skipped: `unreadable (${(e as NodeJS.ErrnoException).code ?? "error"})` };
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

