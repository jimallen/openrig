// Node adapter for local Slack evidence attachments; the descriptor guard is unchanged.
import fs from "node:fs";
import path from "node:path";
import { LOCAL_ATTACHMENT_MAX_BYTES, type LocalAttachment } from "../domain/gateway/slack/slack-delivery.js";

const LOCAL_IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const LOCAL_ATTACHMENT_EXT = new Set([...LOCAL_IMAGE_EXT, ".mp4", ".webm", ".mov", ".pdf"]);

/** Default local-attachment reader: an absolute path with an attachment extension, a regular file
 *  of at most LOCAL_ATTACHMENT_MAX_BYTES, readable — else null (not an attachment), or { skipped }
 *  when it is an attachment that can't be sent (too large, missing, unreadable), so the miss is
 *  logged rather than silent. */
export function defaultReadLocalImage(refPath: string): LocalAttachment | null {
  if (!path.isAbsolute(refPath)) return null;
  if (!LOCAL_ATTACHMENT_EXT.has(path.extname(refPath).toLowerCase())) return null;
  // The path is resolved ONCE: open it, then stat and read that same descriptor, so the file checked is the file
  // sent. O_NONBLOCK keeps the open from waiting on a FIFO (refused below as not a regular file), and the read is
  // bounded by the size just checked.
  let fd: number | null = null;
  try {
    fd = fs.openSync(refPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { skipped: "not a regular file" };
    if (st.size > LOCAL_ATTACHMENT_MAX_BYTES) {
      return { skipped: `${st.size} bytes is over the ${LOCAL_ATTACHMENT_MAX_BYTES}-byte attachment cap` };
    }
    const bytes = new Uint8Array(st.size);
    let read = 0;
    while (read < bytes.length) {
      const n = fs.readSync(fd, bytes, read, bytes.length - read, read);
      if (n === 0) break;
      read += n;
    }
    return { bytes: read === bytes.length ? bytes : bytes.subarray(0, read), filename: path.basename(refPath) };
  } catch (e) {
    return { skipped: `unreadable (${(e as NodeJS.ErrnoException).code ?? "error"})` };
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

