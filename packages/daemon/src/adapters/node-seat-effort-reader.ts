import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { TranscriptTailReader } from "../domain/seat-effort.js";

export const readNodeTranscriptTail: TranscriptTailReader = (filePath: string, maxBytes: number): string => {
  const fd = openSync(filePath, "r");
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    return buffer.toString("utf-8");
  } finally {
    closeSync(fd);
  }
};
