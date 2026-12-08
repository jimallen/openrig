import { readFileSync, realpathSync } from "node:fs";
import type { WorkflowGuidanceFiles } from "../domain/workflow/workflow-guidance.js";

/** Production filesystem adapter for workflow guidance and planning context readers. */
export const nodeWorkflowGuidanceFiles: WorkflowGuidanceFiles = {
  readText: (path) => readFileSync(path, "utf8"),
  realpath: (path) => realpathSync(path),
};
