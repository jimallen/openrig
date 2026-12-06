import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import type { GeneratedFileHygieneFiles } from "../domain/generated-file-hygiene.js";

/** Production filesystem adapter for generated-file Git exclusion hygiene. */
export const nodeGeneratedFileHygieneFiles: GeneratedFileHygieneFiles = {
  exists: (path) => existsSync(path),
  realpathNative: (path) => realpathSync.native(path),
  lstat: (path) => {
    const stat = lstatSync(path);
    return { isFile: () => stat.isFile() };
  },
  stat: (path) => {
    const stat = statSync(path);
    return { isFile: () => stat.isFile() };
  },
  mkdir: (path) => {
    mkdirSync(path);
  },
  readBytes: (path) => readFileSync(path),
  appendText: (path, content) => {
    appendFileSync(path, content);
  },
};
