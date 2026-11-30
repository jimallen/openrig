import { chmodSync, lstatSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { homedir } from "node:os";
import type { InstanceEntryKind, InstancePrivacyPort } from "../domain/instance-privacy.js";
import { osResolvedPath, UnresolvablePathError } from "./os-resolved-path.js";

/** The node filesystem behind the instance privacy port (workspaces-o9o.36). lstat only: a symlink is reported as a
 * symlink and never resolved. */
export function nodeInstancePrivacy(opts: { userHome?: string } = {}): InstancePrivacyPort {
  return {
    userHome: opts.userHome ?? homedir(),
    entry(path) {
      try {
        const stat = lstatSync(path);
        const kind: InstanceEntryKind = stat.isSymbolicLink() ? "symlink"
          : stat.isDirectory() ? "directory"
          : stat.isFile() ? "file"
          : "other";
        return { kind, mode: stat.mode & 0o777 };
      } catch {
        return null;
      }
    },
    realPath(path) {
      // The shared OS-order resolver (workspaces-ijg2). A path it cannot resolve (a dangling link, a loop, a folder that
      // cannot be searched) is one the OS cannot open through this spelling either, so the chmod that follows fails too;
      // the lexical reading, which privateRootRefusal also checks, is what is left to judge.
      try {
        return osResolvedPath(path);
      } catch (error) {
        if (error instanceof UnresolvablePathError) return resolve(path);
        throw error;
      }
    },
    list: (dir) => readdirSync(dir),
    chmod: (path, mode) => chmodSync(path, mode),
  };
}
