import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { TerminalViewsFiles } from "../domain/terminal/terminal-views-store.js";

export const nodeTerminalViewsFiles: TerminalViewsFiles = {
  exists(filePath: string): boolean {
    return existsSync(filePath);
  },
  readUtf8(filePath: string): string {
    return readFileSync(filePath, "utf-8");
  },
  writeAtomically(filePath: string, content: string): void {
    const tmp = `${filePath}.tmp`;
    writeFileSync(tmp, content, "utf-8");
    renameSync(tmp, filePath);
  },
};
