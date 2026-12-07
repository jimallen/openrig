// workspaces-egy6.1 S3b: the node:fs adapter for the profile source shelf (domain/context-packs/profile-source-ports.ts).
// The errno classification the resolver used to do inline lives here, so no errno name crosses into the domain.
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import type { ProfileSourceShelf, SourceRead } from "../domain/context-packs/profile-source-ports.js";
import { instantOf, type Instant } from "../domain/time-values.js";

const codeOf = (err: unknown): string => {
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : "";
};

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export class NodeProfileSourceShelf implements ProfileSourceShelf {
  read(path: string, root: string): SourceRead {
    try {
      return { kind: "text", text: readFileSync(path, "utf-8") };
    } catch (err) {
      const message = (err as Error).message;
      const code = codeOf(err);
      try {
        const stat = lstatSync(path);
        const dangling = stat.isSymbolicLink() && (code === "ENOENT" || code === "ENOTDIR");
        return { kind: "failed", entry: dangling ? "dangling-link" : "unreadable", rootIsDirectory: false, message };
      } catch (lstatErr) {
        const missing = codeOf(lstatErr) === "ENOENT";
        return { kind: "failed", entry: missing ? "missing" : "unreadable", rootIsDirectory: missing && isDirectory(root), message };
      }
    }
  }

  realLocation(path: string): string | null {
    try {
      return realpathSync(path);
    } catch {
      return null;
    }
  }

  modifiedAt(path: string): Instant | undefined {
    try {
      const mtime = statSync(path).mtime;
      return Number.isFinite(mtime.getTime()) ? instantOf(mtime) : undefined;
    } catch {
      return undefined;
    }
  }
}

export function createNodeProfileSourceShelf(): ProfileSourceShelf {
  return new NodeProfileSourceShelf();
}
