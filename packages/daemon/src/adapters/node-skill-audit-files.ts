import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import type { SkillAuditFiles } from "../domain/skill/skill-audit.js";

/** Production filesystem adapter for skill auditing. */
export const nodeSkillAuditFiles: SkillAuditFiles = {
  exists: (path) => existsSync(path),
  readdir: (path) => readdirSync(path),
  stat: (path) => {
    const s = statSync(path);
    return { isFile: () => s.isFile(), isDirectory: () => s.isDirectory() };
  },
  isSymbolicLink: (path) => lstatSync(path).isSymbolicLink(),
  readBytes: (path) => readFileSync(path),
  readText: (path) => readFileSync(path, "utf8"),
};
