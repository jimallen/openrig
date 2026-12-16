import * as fs from "node:fs";
import type { TopologyDefaultsFsOps } from "../domain/topology/topology-defaults-installer.js";

/** Production filesystem adapter for installTopologyDefaults. */
export const nodeTopologyDefaultsFsOps: TopologyDefaultsFsOps = {
  exists: (p) => fs.existsSync(p),
  isDirectory: (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } },
  listFiles: (d) => fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name),
  listDirs: (d) => fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name),
  read: (p) => fs.readFileSync(p, "utf-8"),
  write: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
  mkdirp: (d) => { fs.mkdirSync(d, { recursive: true }); },
};
