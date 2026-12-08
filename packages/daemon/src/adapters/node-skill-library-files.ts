import { existsSync, readdirSync, statSync } from "node:fs";
import type { SkillLibraryFiles } from "../domain/skill/skill-library-discovery.js";

/** Production filesystem adapter for SkillLibraryDiscoveryService. */
export const nodeSkillLibraryFiles: SkillLibraryFiles = {
  exists: (path) => existsSync(path),
  readdir: (path) => readdirSync(path),
  stat: (path) => {
    const s = statSync(path);
    return {
      isDirectory: () => s.isDirectory(),
      isFile: () => s.isFile(),
      size: s.size,
      mtimeMs: s.mtimeMs,
    };
  },
};
