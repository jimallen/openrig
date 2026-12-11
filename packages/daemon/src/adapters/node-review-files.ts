import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import type { SliceDetailFiles } from "../domain/slices/slice-detail-projector.js";
import { presentOrNull } from "./node-file-presence.js";

export const nodeReviewFiles: SliceDetailFiles = {
  readText: (path) => readFileSync(path, "utf8"),
  readBytes: (path) => readFileSync(path),
  readTextIfPresent: (path) => presentOrNull(() => readFileSync(path, "utf8")),
  readBytesIfPresent: (path) => presentOrNull(() => readFileSync(path)),
  entries: (path) => readdirSync(path),
  modifiedAt: (path) => statSync(path).mtime.toISOString(),
  exists: existsSync,
  realPath: realpathSync,
  isDirectory: (p) => statSync(p).isDirectory(),
  isFile: (p) => statSync(p).isFile(),
  isSymbolicLink: (p) => lstatSync(p).isSymbolicLink(),
  readDirEntries: (dirPath) => readdirSync(dirPath, { withFileTypes: true }).map((entry) => ({
    name: entry.name,
    isFile: entry.isFile(),
    isDirectory: entry.isDirectory(),
  })),
  statFile: (filePath) => {
    const st = statSync(filePath);
    return { isFile: st.isFile(), size: st.size, mtimeIso: st.mtime.toISOString() };
  },
};
