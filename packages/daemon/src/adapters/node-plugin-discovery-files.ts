import { existsSync, lstatSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import type { PluginDiscoveryFiles } from "../domain/plugin-discovery-service.js";

/** Production filesystem adapter for PluginDiscoveryService. */
export const nodePluginDiscoveryFiles: PluginDiscoveryFiles = {
  exists: (path) => existsSync(path),
  readdir: (path) => readdirSync(path),
  stat: (path) => {
    const s = statSync(path);
    return {
      isDirectory: () => s.isDirectory(),
      mtimeMs: s.mtimeMs,
      mode: s.mode,
    };
  },
  isSymbolicLink: (path) => lstatSync(path).isSymbolicLink(),
  writeExclusive: (path, content, mode) => {
    writeFileSync(path, content, { mode, flag: "wx" });
  },
  rename: (from, to) => {
    renameSync(from, to);
  },
};
