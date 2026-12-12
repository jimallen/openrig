import { readFileSync } from "node:fs";
import type { BootstrapSpecFile } from "../domain/bootstrap-orchestrator.js";
import { readResultOf } from "./node-file-io.js";

/** The rig spec a direct bootstrap reads, over node:fs: absent only when nothing is at the path (ENOENT). */
export const nodeBootstrapSpecFile: BootstrapSpecFile = {
  read: (path) => readResultOf(() => readFileSync(path, "utf8")),
};
