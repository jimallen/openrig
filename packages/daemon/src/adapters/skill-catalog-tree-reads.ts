// workspaces-je62: the node implementation of the managed skill catalog's CatalogTreeReads port (domain/skill/skill-catalog-tree-reads.ts), and
// of the projection's write half (ProjectionFileOps) over the real file system. It answers as node:fs does and judges nothing. The
// composition root (startup.ts) and the CLI (through skill-loadout-surface.ts) hand them to the catalog's callers.
import nodeFs, { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import type { ProjectionFileOps } from "../domain/skill/skill-catalog.js";
import { guardedFileOpsFrom, type NodeFsWriteLike } from "./node-credential-file-ops.js";
import type { CatalogTreeReads } from "../domain/skill/skill-catalog-tree-reads.js";
import { osRealPath } from "./os-real-path.js";

export const NODE_CATALOG_TREE_READS: CatalogTreeReads = {
  realpath: (path) => osRealPath(path),
  hasEntry: (path) => { try { lstatSync(path); return true; } catch { return false; } },
  pathExists: (path) => existsSync(path),
  lstat: (path) => lstatSync(path),
  readEntries: (path) => readdirSync(path, { withFileTypes: true }),
  readText: (path) => readFileSync(path, "utf8"),
  readBytes: (path) => readFileSync(path),
};

/** The node:fs surface projectionFileOpsFrom uses beyond the write half's, typed structurally. */
export interface NodeFsProjectionLike extends NodeFsWriteLike {
  mkdirSync(path: string, options: { mode: number } | { recursive: true }): unknown;
  mkdtempSync(prefix: string): string;
  rmSync(path: string, options: { force: true; recursive?: boolean }): void;
  readdirSync(path: string): string[];
  lstatSync(path: string): { isSymbolicLink(): boolean; isFile(): boolean; isDirectory(): boolean; mode: number; dev: number; ino: number; uid: number };
  writeSync(fd: number, buffer: Uint8Array, offset: number, length: number): number;
}

export function projectionFileOpsFrom(fs: NodeFsProjectionLike): ProjectionFileOps {
  return {
    ...guardedFileOpsFrom(fs, () => (typeof process.getuid === "function" ? process.getuid() : -1), () => randomBytes(6).toString("hex"), () => process.pid),
    makeDirectory: (path, mode) => { fs.mkdirSync(path, { mode }); },
    makeDirectories: (path) => { fs.mkdirSync(path, { recursive: true }); },
    makeTemporaryDirectory: (prefix) => fs.mkdtempSync(prefix),
    removeTree: (path) => { fs.rmSync(path, { recursive: true, force: true }); },
    listDirectory: (path) => fs.readdirSync(path),
    entryAt: (path) => {
      try {
        const st = fs.lstatSync(path);
        const kind = st.isSymbolicLink() ? "link" : st.isFile() ? "file" : st.isDirectory() ? "directory" : "other";
        return { kind, dev: st.dev, ino: st.ino, uid: st.uid, mode: st.mode };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      }
    },
    writeBytes: (fd, bytes) => {
      for (let done = 0; done < bytes.length;) done += fs.writeSync(fd, bytes, done, bytes.length - done);
    },
  };
}

export const NODE_PROJECTION_FILE_OPS: ProjectionFileOps = projectionFileOpsFrom(nodeFs);
