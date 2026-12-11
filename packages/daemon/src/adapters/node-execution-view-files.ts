import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statfsSync, statSync } from "node:fs";
import type { ExecutionViewFiles } from "../domain/execution-view.js";
import { presentOrNull } from "./node-file-presence.js";

export const nodeExecutionViewFiles: ExecutionViewFiles = {
  exists: (filePath) => existsSync(filePath),
  isDirectory: (filePath) => statSync(filePath).isDirectory(),
  isFile: (filePath) => statSync(filePath).isFile(),
  isSymbolicLink: (filePath) => lstatSync(filePath).isSymbolicLink(),
  listDir: (dirPath) => readdirSync(dirPath),
  realpath: (filePath) => realpathSync(filePath),
  readText: (filePath) => readFileSync(filePath, "utf8"),
  readBytes: (filePath) => readFileSync(filePath),
  readTextIfPresent: (filePath) => presentOrNull(() => readFileSync(filePath, "utf8")),
  readBytesIfPresent: (filePath) => presentOrNull(() => readFileSync(filePath)),
  readdir: (dirPath) => readdirSync(dirPath),
  statSignature: (filePath) => {
    try {
      const s = lstatSync(filePath, { bigint: true });
      return [String(s.ino), String(s.size), String(s.mtimeNs), String(s.ctimeNs)];
    } catch {
      return null;
    }
  },
  statfs: (filePath) => {
    const st = statfsSync(filePath);
    return { bavail: st.bavail, bsize: st.bsize };
  },
};
