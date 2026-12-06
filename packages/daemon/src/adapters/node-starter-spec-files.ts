import * as fs from "node:fs";
import type { StarterSpecFiles } from "../domain/workflow/starter-spec-loader.js";

export const nodeStarterSpecFiles: StarterSpecFiles = {
  listFiles(dir: string): string[] | null {
    try {
      return fs.readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name);
    } catch {
      return null;
    }
  },
  readUtf8(filePath: string): string {
    return fs.readFileSync(filePath, "utf-8");
  },
};
