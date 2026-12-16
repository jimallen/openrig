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
      // The shared OS-order resolver (workspaces-ijg2). Used for the user's home, which is only compared against: a home it
      // cannot resolve falls back to the lexical reading. A private root is judged through osLocation, which has no fallback.
      try {
        return osResolvedPath(path);
      } catch (error) {
        if (error instanceof UnresolvablePathError) return resolve(path);
        throw error;
      }
    },
    osLocation(path) {
      // The shared OS-order resolver, failing closed (ijg2 F1): a path it cannot resolve has no location to judge or act on.
      try {
        return { kind: "known", path: osResolvedPath(path) };
      } catch (error) {
        if (error instanceof UnresolvablePathError) return { kind: "unknowable", reason: error.reason };
        throw error;
      }
    },
    list: (dir) => readdirSync(dir),
    chmod: (path, mode) => { chmodSync(path, mode); },
  };
}
