import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative as relativePath, resolve, sep } from "node:path";
import type { ConfinedCwd, WorkingDirectory } from "@openrig/daemon/edg";

/** Resolves step directories against the invocation directory, never outside it. */
export class EdgWorkingDirectory implements WorkingDirectory {
  private readonly root: string;

  constructor(root: string) {
    this.root = realpathSync(root);
    if (!statSync(this.root).isDirectory()) throw new Error("invocation root is not a directory");
  }

  confine(relative: string | undefined): ReturnType<WorkingDirectory["confine"]> {
    if (relative !== undefined && (relative === "" || relative.includes("\0") || isAbsolute(relative) || relative.split(/[\\/]/u).includes(".."))) {
      return { ok: false, reason: "cwd must be a relative path without parent segments" };
    }
    try {
      const cwd = realpathSync(resolve(this.root, relative ?? "."));
      const fromRoot = relativePath(this.root, cwd);
      if (fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot) || !statSync(cwd).isDirectory()) {
        return { ok: false, reason: "cwd is outside the invocation root or is not a directory" };
      }
      return { ok: true, cwd: cwd as ConfinedCwd };
    } catch {
      return { ok: false, reason: "cwd cannot be resolved" };
    }
  }
}
