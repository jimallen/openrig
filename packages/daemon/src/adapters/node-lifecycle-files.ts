import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import type { WorkflowReconciliationFiles } from "../domain/workflow/workflow-reconciliation.js";
import { presentOrNull } from "./node-file-presence.js";

/** Production filesystem adapter for lifecycle manifest validation, compilation, and reconciliation. */
export const nodeLifecycleFiles: WorkflowReconciliationFiles = {
  exists: (filePath) => existsSync(filePath),
  isDirectory: (filePath) => lstatSync(filePath).isDirectory(),
  isFile: (filePath) => statSync(filePath).isFile(),
  isSymbolicLink: (filePath) => lstatSync(filePath).isSymbolicLink(),
  listDir: (dirPath) => readdirSync(dirPath),
  realpath: (filePath) => realpathSync(filePath),
  readText: (filePath) => readFileSync(filePath, "utf8"),
  readBytes: (filePath) => readFileSync(filePath),
  readTextIfPresent: (filePath) => presentOrNull(() => readFileSync(filePath, "utf8")),
  readBytesIfPresent: (filePath) => presentOrNull(() => readFileSync(filePath)),
  statSignature: (filePath) => {
    try {
      const s = lstatSync(filePath, { bigint: true });
      return [String(s.ino), String(s.size), String(s.mtimeNs), String(s.ctimeNs)];
    } catch {
      return null;
    }
  },
};
