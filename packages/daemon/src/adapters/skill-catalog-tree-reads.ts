// workspaces-je62: the node implementation of the managed skill catalog's CatalogTreeReads port (domain/skill/skill-catalog-tree-reads.ts), and
// of the projection's write half (ProjectionFileOps) over the real file system. It answers as node:fs does and judges nothing. The
// composition root (startup.ts) and the CLI (through skill-loadout-surface.ts) hand them to the catalog's callers.
import nodeFs, { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { projectionFileOpsFrom, type ProjectionFileOps } from "../domain/skill/skill-catalog.js";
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

export const NODE_PROJECTION_FILE_OPS: ProjectionFileOps = projectionFileOpsFrom(nodeFs);
