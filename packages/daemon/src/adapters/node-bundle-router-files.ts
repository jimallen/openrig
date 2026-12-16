import fs from "node:fs";
import nodePath from "node:path";
import type { BundleRouterFiles } from "../domain/bundle/bundle-ports.js";

// The node:fs adapter of the bundle content routers' file operations (workspaces-egy6.1, build-arch R6: these object literals were built
// inside the domain's bundle-content-routing.ts).

const isDirectory = (p: string): boolean => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

export function createNodeBundleRouterFiles(): BundleRouterFiles {
  return {
    skills: {
      exists: (p) => fs.existsSync(p),
      copyFile: (s, d) => { fs.copyFileSync(s, d); },
      mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
    },
    plugins: {
      exists: (p) => fs.existsSync(p),
      isDirectory,
      mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
      copyDir: (s, d) => { fs.cpSync(s, d, { recursive: true }); },
    },
    workflowSpecs: {
      exists: (p) => fs.existsSync(p),
      copyFile: (s, d) => { fs.copyFileSync(s, d); },
      mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
    },
    contextPacks: {
      exists: (p) => fs.existsSync(p),
      isDirectory,
      readFile: (p) => fs.readFileSync(p, "utf8"),
      listFiles: (dir) => {
        const files: string[] = [];
        const walk = (current: string, prefix: string): void => {
          for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const child = nodePath.join(current, entry.name);
            const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
            if (entry.isDirectory()) walk(child, relativePath);
            else if (entry.isFile()) files.push(relativePath);
          }
        };
        walk(dir, "");
        return files;
      },
      mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
      copyDir: (s, d) => { fs.cpSync(s, d, { recursive: true }); },
    },
    agentImages: {
      exists: (p) => fs.existsSync(p),
      isDirectory,
      mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
      copyDir: (s, d) => { fs.cpSync(s, d, { recursive: true }); },
    },
  };
}
