// workspaces-egy6.1 S3: the node:fs adapter for the policies context's ports (domain/policies/policy-ports.ts).
// The listing walk, its sort, the absent-pool rule and the stat/read behaviour are the ones the domain ran before the move.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ArtifactPoolSource, WatchedFileMeter } from "../domain/policies/policy-ports.js";

function isAbsentError(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "ENOENT";
}

function listFiles(rootDir: string, recursive: boolean): string[] {
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch (err) {
    if (isAbsentError(err)) return [];
    throw err;
  }
  const out: string[] = [];
  for (const entry of entries) {
    const full = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      if (recursive) out.push(...listFiles(full, recursive));
      continue;
    }
    if (entry.isFile()) out.push(full);
  }
  return out.sort((a, b) => a.localeCompare(b));
}

export function createNodeArtifactPoolSource(): ArtifactPoolSource {
  return {
    listFiles,
    isRegularFile(path: string): boolean {
      try {
        return statSync(path).isFile();
      } catch {
        return false;
      }
    },
    readText(path: string): string | null {
      try {
        return readFileSync(path, "utf-8");
      } catch {
        return null;
      }
    },
  };
}

export function createNodeWatchedFileMeter(): WatchedFileMeter {
  return { sizeOf: (path: string): number => statSync(path).size };
}
