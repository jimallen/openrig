import { existsSync, readFileSync } from "node:fs";
import type { SystemWorldFiles } from "../domain/system-world.js";

export const nodeSystemWorldFiles: SystemWorldFiles = {
  exists(filePath: string): boolean {
    return existsSync(filePath);
  },
  readUtf8(filePath: string): string {
    return readFileSync(filePath, "utf8");
  },
};
