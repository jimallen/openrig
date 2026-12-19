// workspaces-43k2.95 (U18 F238): Thin Node filesystem adapter for ScopeFsDeps,
// replacing the route-local realFs previously embedded in routes/scopes.ts.
import * as fs from "node:fs";
import type { ScopeFsDeps } from "../domain/scope/scope-view-projection.js";

function isEnoent(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}

export const nodeScopeFs: ScopeFsDeps = {
  readBytes: (p) => {
    try {
      return fs.readFileSync(p);
    } catch (err) {
      if (isEnoent(err)) return null;
      throw err;
    }
  },
  realpath: (p) => fs.realpathSync(p),
  exists: (p) => fs.existsSync(p),
  readFile: (p) => {
    try {
      return fs.readFileSync(p, "utf-8");
    } catch {
      return null;
    }
  },
  listDir: (p) => {
    try {
      return fs.readdirSync(p);
    } catch {
      return [];
    }
  },
  isDirectory: (p) => {
    try {
      return fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  },
};
