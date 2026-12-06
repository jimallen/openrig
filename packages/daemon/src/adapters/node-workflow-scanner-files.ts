import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import type { WorkflowFolderScannerFiles } from "../domain/spec-library-workflow-scanner.js";

/** Production filesystem adapter for scanWorkflowSpecFolder. */
export const nodeWorkflowFolderScannerFiles: WorkflowFolderScannerFiles = {
  exists: (path) => existsSync(path),
  readdir: (path) => readdirSync(path),
  stat: (path) => {
    const s = statSync(path);
    return { isFile: () => s.isFile(), mtimeMs: s.mtimeMs };
  },
  readText: (path) => readFileSync(path, "utf-8"),
};
