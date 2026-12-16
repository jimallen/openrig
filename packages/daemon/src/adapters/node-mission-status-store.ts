// workspaces-pocg.32.1 — the node file system adapter for the slices context's MissionStatusStore port.
import * as fs from "node:fs";
import type { MissionStatusStore } from "../domain/slices/mission-status.js";

export const nodeMissionStatusStore: MissionStatusStore = {
  documentExists: (documentPath) => fs.existsSync(documentPath),
  readDocument: (documentPath) => fs.readFileSync(documentPath, "utf8"),
  writeDocument: (documentPath, text) => { fs.writeFileSync(documentPath, text); },
};
