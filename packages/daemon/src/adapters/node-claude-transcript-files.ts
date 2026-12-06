import { existsSync, readdirSync } from "node:fs";
import type { ClaudeTranscriptFiles } from "../domain/continuity-policy-materializer.js";

export const nodeClaudeTranscriptFiles: ClaudeTranscriptFiles = {
  exists(filePath: string): boolean {
    return existsSync(filePath);
  },
  listSubdirectories(dir: string): string[] | null {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
    } catch {
      return null;
    }
  },
};
