import { existsSync, readFileSync } from "node:fs";
import type { SessionJsonlFileReader } from "../domain/session-jsonl.js";

export const nodeSessionJsonlFileReader: SessionJsonlFileReader = {
  readUtf8(path: string): string | null {
    if (!existsSync(path)) return null;
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  },
};
