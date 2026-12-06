import * as fs from "node:fs";
import type { BoundedTextReader } from "../domain/classification-sources.js";

export const readBoundedSourceFile: BoundedTextReader = (file: string, limit: number): string => {
  const fd = fs.openSync(file, "r");
  try {
    if (!fs.fstatSync(fd).isFile()) throw Error(`not a regular source file: ${file}`);
    const bytes = Buffer.alloc(limit + 1);
    let used = 0;
    let count = 0;
    while (used < bytes.length && (count = fs.readSync(fd, bytes, used, bytes.length - used, null))) used += count;
    if (used > limit) throw Error(`source byte limit: ${file}`);
    return bytes.subarray(0, used).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
};
