import { readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { SpecLibraryFiles } from "../domain/spec-library-service.js";

/** Production filesystem adapter for SpecLibraryService. */
export const nodeSpecLibraryFiles: SpecLibraryFiles = {
  realpath: (path) => realpathSync(path),
  readdirWithTypes: (path) => readdirSync(path, { withFileTypes: true }).map((entry) => ({
    name: entry.name,
    isDirectory: () => entry.isDirectory(),
    isFile: () => entry.isFile(),
    isSymbolicLink: () => entry.isSymbolicLink(),
  })),
  stat: (path) => {
    const s = statSync(path);
    return {
      isDirectory: () => s.isDirectory(),
      isFile: () => s.isFile(),
      mtimeMs: s.mtimeMs,
    };
  },
  unlink: (path) => {
    unlinkSync(path);
  },
  writeText: (path, content) => {
    writeFileSync(path, content, "utf-8");
  },
};
