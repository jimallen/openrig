import * as fs from "node:fs";
import type { SliceIndexerDirEntry, SliceIndexerFiles } from "../domain/slices/slice-indexer.js";

export const nodeSliceIndexerFiles: SliceIndexerFiles = {
  exists: (absPath) => fs.existsSync(absPath),
  isDirectory: (absPath) => {
    try {
      return fs.statSync(absPath).isDirectory();
    } catch {
      return false;
    }
  },
  statMtimeMs: (absPath) => {
    try {
      return fs.statSync(absPath).mtimeMs;
    } catch {
      return null;
    }
  },
  readText: (absPath) => fs.readFileSync(absPath, "utf8"),
  listEntries: (absPath): SliceIndexerDirEntry[] =>
    fs.readdirSync(absPath, { withFileTypes: true }).map((entry) => ({
      name: entry.name,
      isDirectory: entry.isDirectory(),
      isFile: entry.isFile(),
    })),
  listNames: (absPath) => fs.readdirSync(absPath),
};
