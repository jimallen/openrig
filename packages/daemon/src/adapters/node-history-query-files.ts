import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import type { HistoryQueryFiles } from "../domain/history-query.js";

export const nodeHistoryQueryFiles: HistoryQueryFiles = {
  exists(filePath: string): boolean {
    return existsSync(filePath);
  },
  listSubdirectories(dir: string): string[] | null {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      return null;
    }
  },
  listNames(dir: string): string[] | null {
    try {
      return readdirSync(dir);
    } catch {
      return null;
    }
  },
  fileSize(filePath: string): number {
    return statSync(filePath).size;
  },
  readUtf8(filePath: string): string {
    return readFileSync(filePath, "utf-8");
  },
};
