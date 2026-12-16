// The HTTP reader and explicit local TUI reader share the same containment and bytes.
import * as path from "node:path";
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import type { FileReader } from "./files-ports.js";
import type { PathSafety } from "./path-safety.js";
import type { Instant } from "../time-values.js";

export const FILE_READ_TRUNCATION_BYTES = 1_048_576;

/** One allowed file as read: where it is, its text (cut at the truncation limit on a character boundary) and its facts. */
export interface AllowedFileRead {
  root: string; path: string; absolutePath: string; resolvedPath: string; content: string; binary: boolean;
  mtime: Instant; contentHash: string; size: number; truncated: boolean; truncatedAtBytes: number | null; totalBytes: number;
}

export function readAllowedFile(pathSafety: PathSafety, reader: FileReader, root: string, relativePath: string): AllowedFileRead {
  const resolved = pathSafety.resolveFile(root, relativePath);
  const stat = reader.facts(resolved);
  if (stat.kind === "unreadable") throw new Error(stat.message);
  const read = reader.readBytes(resolved);
  if (read.kind === "unreadable") throw new Error(read.message);
  const fullContent = Buffer.from(read.bytes);
  const truncated = fullContent.length > FILE_READ_TRUNCATION_BYTES;
  const binary = fullContent.includes(0) || !isUtf8(fullContent);
  let returnedBytes = Math.min(fullContent.length, FILE_READ_TRUNCATION_BYTES);
  if (truncated && !binary) {
    // When the next byte continues a UTF-8 sequence, leave that whole character
    // for the unread suffix instead of decoding an incomplete prefix as U+FFFD.
    while (returnedBytes > 0) {
      const nextByte = fullContent[returnedBytes];
      if (nextByte === undefined || (nextByte & 0xc0) !== 0x80) break;
      returnedBytes--;
    }
  }
  const returned = fullContent.subarray(0, returnedBytes);
  const allowlistEntry = pathSafety.allowlist.find((entry) => entry.name === root);
  if (!allowlistEntry) {
    throw new Error(`Allowlist root not found: ${root}`);
  }
  return {
    root, path: relativePath, absolutePath: resolved,
    resolvedPath: path.relative(allowlistEntry.canonicalPath, resolved),
    content: returned.toString("utf8"),
    binary,
    mtime: stat.mtime, contentHash: createHash("sha256").update(fullContent).digest("hex"),
    size: stat.size, truncated, truncatedAtBytes: truncated ? returnedBytes : null,
    totalBytes: fullContent.length,
  };
}
