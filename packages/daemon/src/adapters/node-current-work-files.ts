import fs from "node:fs";
import type { CurrentWorkFiles } from "../domain/current-work.js";
import { presentOrNull } from "./node-file-io.js";

/** Production filesystem adapter for current-work derivation and work-node resolution. */
export const nodeCurrentWorkFiles: CurrentWorkFiles = {
  exists: (filePath) => fs.existsSync(filePath),
  isFile: (filePath) => fs.statSync(filePath).isFile(),
  fileAt: (filePath) => {
    const isFile = presentOrNull(() => fs.statSync(filePath).isFile(), ["ENOENT", "ENOTDIR"]);
    return isFile === null ? "absent" : isFile ? "file" : "not_file";
  },
  readdir: (dirPath) => fs.readdirSync(dirPath),
  readdirDirs: (dirPath) => fs.readdirSync(dirPath, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name),
  readText: (filePath) => fs.readFileSync(filePath, "utf8"),
};
