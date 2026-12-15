import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { CodexRolloutHeaderRead } from "../domain/model-divergence/current-generation-record.js";

const MAX_HEADER_BYTES = 8 * 1024 * 1024;

/** Read the first line from the same descriptor that supplies the record bytes. */
export function readCodexRolloutHeaderFromFd(fd: number, totalBytes: number): string {
  let header = "";
  for (let offset = 0; offset < Math.min(totalBytes, MAX_HEADER_BYTES) && !header.includes("\n");) {
    const chunk = Buffer.alloc(Math.min(64 * 1024, totalBytes - offset, MAX_HEADER_BYTES - offset));
    const n = readSync(fd, chunk, 0, chunk.length, offset);
    if (!n) break;
    header += chunk.subarray(0, n).toString("utf8");
    offset += n;
  }
  return header;
}

/** Path-based adapter for a resolver; callers that serve bytes recheck their open descriptor. */
export function readCodexRolloutHeader(path: string): CodexRolloutHeaderRead {
  let fd: number;
  try { fd = openSync(path, "r"); }
  catch (error) { return { kind: "unreadable", detail: (error as Error).message }; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { kind: "unreadable", detail: "record is not a regular file" };
    return { kind: "readable", text: readCodexRolloutHeaderFromFd(fd, stat.size) };
  } catch (error) { return { kind: "unreadable", detail: (error as Error).message }; }
  finally { closeSync(fd); }
}
