import fs from "node:fs";
import type { DotGitEntryKind } from "../domain/provider/codex/codex-git-add-dirs.js";

/** Concrete Node filesystem probe for `<cwd>/.git` (directory vs worktree/submodule file vs missing vs unreadable). */
export function nodeDotGitProbe(dotGitPath: string): DotGitEntryKind {
  try {
    const stat = fs.statSync(dotGitPath);
    return stat.isDirectory() ? "directory" : "file";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
  }
}

/** Concrete Node recursive directory creator for Codex team workspace roots. */
export function nodeMkdirRecursive(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}
