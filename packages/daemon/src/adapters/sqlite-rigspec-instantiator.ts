import fs from "node:fs";
import type { RigSpecInstantiatorFiles } from "../domain/rigspec-instantiator.js";

export const nodeRigSpecInstantiatorFiles: RigSpecInstantiatorFiles = {
  exists: (p) => fs.existsSync(p),
  isDirectory: (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } },
  listFiles: (d) => fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name),
  listDirs: (d) => fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name),
  readFile: (p) => fs.readFileSync(p, "utf-8"),
  writeFile: (p, content) => { fs.writeFileSync(p, content, "utf-8"); },
  mkdirRecursive: (d) => { fs.mkdirSync(d, { recursive: true }); },
};
