// The Node adapter for the workspace scaffold's InitializationFsOps port (workspaces-egy6.1 S2b): the only place the scaffold touches the disk.
import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import type { InitializationFsOps } from "../domain/workspace/default-workspace-scaffold.js";

export function nodeInitializationFs(): InitializationFsOps {
  return {
    pathKind(path) {
      try {
        const value = lstatSync(path);
        if (value.isDirectory()) return "directory";
        if (value.isFile()) return "file";
        return "other";
      } catch {
        return "missing";
      }
    },
    mkdirp: (path) => mkdirSync(path, { recursive: true }),
    writeFile: (path, content) => { writeFileSync(path, content, "utf8"); },
  };
}
