import { readdirSync, readFileSync, realpathSync } from "node:fs";
import type { OperatingPostureFiles } from "../domain/rig-mode/operating-posture.js";

export const nodeOperatingPostureFiles: OperatingPostureFiles = {
  readBytes: (filePath) => readFileSync(filePath),
  readText: (filePath) => readFileSync(filePath, "utf8"),
  readdir: (dirPath) => readdirSync(dirPath),
  realpath: (filePath) => realpathSync(filePath),
};
